import { checkpointJob, prepareJobCommit } from '../background-jobs.js';
import { recordEffects } from '../background-effects.js';
import crypto from 'node:crypto';
import { chatFileVersion, foregroundSaved, isStaleBackgroundSave, notifyBackgroundChange, prepareForegroundSave } from '../background-generation.js';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import process from 'node:process';

import express from 'express';
import sanitize from 'sanitize-filename';
import { sync as writeFileAtomicSync } from 'write-file-atomic';
import _ from 'lodash';

import validateAvatarUrlMiddleware from '../middleware/validateFileName.js';
import {
    getConfigValue,
    getUniqueName,
    humanizedDateTime,
    tryParse,
    generateTimestamp,
    removeOldBackups,
    formatBytes,
    tryWriteFileSync,
    tryDeleteFile,
    readFirstLine,
    isPathUnderParent,
    sanitizeFileName,
} from '../util.js';

const isBackupEnabled = !!getConfigValue('backups.chat.enabled', true, 'boolean');
const maxTotalChatBackups = Number(getConfigValue('backups.chat.maxTotalBackups', -1, 'number'));
const throttleInterval = Number(getConfigValue('backups.chat.throttleInterval', 10_000, 'number'));
const checkIntegrity = !!getConfigValue('backups.chat.checkIntegrity', true, 'boolean');

export const CHAT_BACKUPS_PREFIX = 'chat_';

/**
 * Builds a stable filename key for a chat's backups.
 * Non-ASCII characters are replaced with underscores, so names such as CJK ones
 * would all collapse to the same key and share one backup quota. A short hash of
 * the raw name keeps those keys distinct while ASCII names stay unchanged (#5780).
 * @param {string} name The name of the chat.
 * @returns {string} Sanitized filename key for the backup files.
 */
export function getBackupKey(name) {
    const sanitized = sanitize(name).replace(/[^a-z0-9]/gi, '_').toLowerCase();
    if (/[^\x20-\x7E]/.test(name)) {
        const hash = crypto.createHash('sha256').update(name).digest('hex').slice(0, 8);
        return `${sanitized}_${hash}`;
    }
    return sanitized;
}

/**
 * Saves a chat to the backups directory.
 * The chat file that was just written is cloned (reflink where the filesystem supports it) instead of
 * re-serializing the chat data, which makes backups nearly free on CoW filesystems like btrfs.
 * @param {string} directory The user's backup directory.
 * @param {string} name The name of the chat.
 * @param {string} data The serialized chat to save. Used as a fallback when the chat file is gone.
 * @param {string} backupPrefix The file prefix. Typically CHAT_BACKUPS_PREFIX.
 * @param {string} [chatFilePath] Path to the already written chat file.
 * @returns
 */
function backupChat(directory, name, data, backupPrefix = CHAT_BACKUPS_PREFIX, chatFilePath = null) {
    try {
        if (!isBackupEnabled) { return; }
        if (!fs.existsSync(directory)) {
            console.error(`The chat couldn't be backed up because no directory exists at ${directory}!`);
        }
        name = getBackupKey(name);

        const backupFile = path.join(directory, `${backupPrefix}${name}_${generateTimestamp()}.jsonl`);

        let backedUp = false;
        if (chatFilePath) {
            try {
                // COPYFILE_FICLONE falls back to a regular copy on filesystems without reflink support.
                fs.copyFileSync(chatFilePath, backupFile, fs.constants.COPYFILE_FICLONE);
                backedUp = true;
            } catch (error) {
                // The source chat can be deleted or renamed before a throttled trailing backup runs.
                if (error?.code !== 'ENOENT') {
                    console.debug(`Could not clone chat file ${chatFilePath} for backup, writing serialized data instead:`, error?.message);
                }
            }
        }

        if (!backedUp) {
            tryWriteFileSync(backupFile, data);
        }

        removeOldBackups(directory, `${backupPrefix}${name}_`);
        if (isNaN(maxTotalChatBackups) || maxTotalChatBackups < 0) {
            return;
        }
        removeOldBackups(directory, backupPrefix, maxTotalChatBackups);
    } catch (err) {
        console.error(`Could not backup chat for ${name}`, err);
    }
}

/**
 * @type {Map<string, import('lodash').DebouncedFunc<typeof backupChat>>}
 */
const backupFunctions = new Map();

// Upper bound so the map cannot grow without limit across many chats/characters.
const MAX_BACKUP_FUNCTIONS = 1000;

/**
 * Evicts a backup function from the map, flushing any pending trailing backup first
 * so that dropping the entry never loses a queued backup.
 * @param {string} key Backup function key
 */
function evictBackupFunction(key) {
    const func = backupFunctions.get(key);
    if (!func) {
        return;
    }
    try {
        func.flush();
    } catch {
        // Ignore flush errors (e.g. process shutdown).
    }
    backupFunctions.delete(key);
}

/**
 * Removes the backup throttle entry for a user + chat name and cancels any pending
 * trailing backup. Called when a chat is deleted or renamed so we neither keep the
 * entry forever nor back up a chat that no longer exists under that name.
 * Safe to call when there is no entry; a fresh throttle is created on the next save.
 * @param {string} handle User handle
 * @param {string} name Chat name (character folder name or group chat id)
 */
function removeBackupFunction(handle, name) {
    const key = `${handle} ${name}`;
    const func = backupFunctions.get(key);
    if (!func) {
        return;
    }
    try {
        // Drop any queued trailing backup instead of flushing it, since the chat
        // file is being deleted/renamed and must not be backed up under the old key.
        func.cancel?.();
    } catch {
        // Ignore cancel errors.
    }
    backupFunctions.delete(key);
}

/**
 * Gets a backup function for a user and chat.
 * Throttling is keyed per user and chat so that rapid saves in one chat cannot
 * swallow the throttled backup of another chat saved in the same window.
 * @param {string} handle User handle
 * @param {string} name The name of the chat, as passed to backupChat
 * @returns {typeof backupChat} Backup function
 */
function getBackupFunction(handle, name) {
    const key = `${handle} ${name}`;
    if (!backupFunctions.has(key)) {
        backupFunctions.set(key, _.throttle(backupChat, throttleInterval, { leading: true, trailing: true }));
        if (backupFunctions.size > MAX_BACKUP_FUNCTIONS) {
            // Map preserves insertion order, so the first key is the oldest.
            const oldestKey = backupFunctions.keys().next().value;
            if (oldestKey !== undefined && oldestKey !== key) {
                evictBackupFunction(oldestKey);
            }
        }
    }
    return backupFunctions.get(key) || (() => { });
}

/**
 * Gets a preview message from a chat message string.
 * @param {string} [lastMessage] - The message to truncate
 * @returns {string} A truncated preview of the last message or empty string if no messages
 */
function getPreviewMessage(lastMessage) {
    const strlen = 400;

    if (!lastMessage) {
        return '';
    }

    return lastMessage.length > strlen
        ? '...' + lastMessage.substring(lastMessage.length - strlen)
        : lastMessage;
}

/**
 * @typedef {object} ChatFile
 * @property {string} [pngFile] - The avatar file name of the character the chat belongs to
 * @property {string} [groupId] - The ID of the group the chat belongs to
 * @property {string} filePath - The path to the chat file
 * @property {number} mtime - When the chat file was last changed
 */

/**
 * Lists all chat files of a user: character chats, group chats, and chats that belong to neither.
 * @param {import('../users.js').UserDirectoryList} directories - User directories
 * @returns {Promise<ChatFile[]>} The chat files, in no particular order
 */
async function listAllChatFiles(directories) {
    /** @type {ChatFile[]} */
    const allChatFiles = [];

    const getCharacterChatFiles = async () => {
        const pngDirents = await fs.promises.readdir(directories.characters, { withFileTypes: true });
        const pngFiles = pngDirents.filter(e => e.isFile() && path.extname(e.name) === '.png').map(e => e.name);

        for (const pngFile of pngFiles) {
            const chatsDirectory = pngFile.replace('.png', '');
            const pathToChats = path.join(directories.chats, chatsDirectory);
            if (!fs.existsSync(pathToChats)) {
                continue;
            }
            const pathStats = await fs.promises.stat(pathToChats);
            if (pathStats.isDirectory()) {
                const chatFiles = await fs.promises.readdir(pathToChats);
                const jsonlFiles = chatFiles.filter(file => path.extname(file) === '.jsonl');

                for (const file of jsonlFiles) {
                    const filePath = path.join(pathToChats, file);
                    const stats = await fs.promises.stat(filePath);
                    allChatFiles.push({ pngFile, filePath, mtime: stats.mtimeMs });
                }
            }
        }
    };

    const getGroupChatFiles = async () => {
        const groupDirents = await fs.promises.readdir(directories.groups, { withFileTypes: true });
        const groups = groupDirents.filter(e => e.isFile() && path.extname(e.name) === '.json').map(e => e.name);

        for (const group of groups) {
            try {
                const groupPath = path.join(directories.groups, group);
                const groupContents = await fs.promises.readFile(groupPath, 'utf8');
                const groupData = JSON.parse(groupContents);

                if (Array.isArray(groupData.chats)) {
                    for (const chat of groupData.chats) {
                        const filePath = path.join(directories.groupChats, sanitize(`${chat}.jsonl`));
                        if (!fs.existsSync(filePath)) {
                            continue;
                        }
                        const stats = await fs.promises.stat(filePath);
                        allChatFiles.push({ groupId: groupData.id, filePath, mtime: stats.mtimeMs });
                    }
                }
            } catch (error) {
                // Skip group files that can't be read or parsed
                continue;
            }
        }
    };

    const getRootChatFiles = async () => {
        const dirents = await fs.promises.readdir(directories.chats, { withFileTypes: true });
        const chatFiles = dirents.filter(e => e.isFile() && path.extname(e.name) === '.jsonl').map(e => e.name);

        for (const file of chatFiles) {
            const filePath = path.join(directories.chats, file);
            const stats = await fs.promises.stat(filePath);
            allChatFiles.push({ filePath, mtime: stats.mtimeMs });
        }
    };

    await Promise.allSettled([getCharacterChatFiles(), getGroupChatFiles(), getRootChatFiles()]);

    return allChatFiles;
}

/**
 * Cuts out the part of a message around the first search term found in it.
 * @param {string} message - The message text
 * @param {string[]} fragments - The lowercase search terms
 * @returns {string} The excerpt
 */
function getMatchPreview(message, fragments) {
    const strlen = 400;
    const lowered = message.toLowerCase();
    const positions = fragments.map(fragment => lowered.indexOf(fragment)).filter(index => index >= 0);
    const start = Math.max(0, Math.min(...positions, message.length) - strlen / 4);
    const end = start + strlen;
    return (start > 0 ? '...' : '') + message.substring(start, end) + (end < message.length ? '...' : '');
}

process.on('exit', () => {
    for (const func of backupFunctions.values()) {
        func.flush();
    }
});

/**
 * Imports a chat from Ooba's format.
 * @param {string} userName User name
 * @param {string} characterName Character name
 * @param {object} jsonData JSON data
 * @returns {string} Chat data
 */
function importOobaChat(userName, characterName, jsonData) {
    /** @type {object[]} */
    const chat = [{
        chat_metadata: {},
        user_name: 'unused',
        character_name: 'unused',
    }];

    for (const arr of jsonData.data_visible) {
        if (arr[0]) {
            const userMessage = {
                name: userName,
                is_user: true,
                send_date: new Date().toISOString(),
                mes: arr[0],
                extra: {},
            };
            chat.push(userMessage);
        }
        if (arr[1]) {
            const charMessage = {
                name: characterName,
                is_user: false,
                send_date: new Date().toISOString(),
                mes: arr[1],
                extra: {},
            };
            chat.push(charMessage);
        }
    }

    return chat.map(obj => JSON.stringify(obj)).join('\n');
}

/**
 * Imports a chat from Agnai's format.
 * @param {string} userName User name
 * @param {string} characterName Character name
 * @param {object} jsonData Chat data
 * @returns {string} Chat data
 */
function importAgnaiChat(userName, characterName, jsonData) {
    /** @type {object[]} */
    const chat = [{
        chat_metadata: {},
        user_name: 'unused',
        character_name: 'unused',
    }];

    for (const message of jsonData.messages) {
        const isUser = !!message.userId;
        chat.push({
            name: isUser ? userName : characterName,
            is_user: isUser,
            send_date: new Date().toISOString(),
            mes: message.msg,
            extra: {},
        });
    }

    return chat.map(obj => JSON.stringify(obj)).join('\n');
}

/**
 * Imports a chat from CAI Tools format.
 * @param {string} userName User name
 * @param {string} characterName Character name
 * @param {object} jsonData JSON data
 * @returns {string[]} Converted data
 */
function importCAIChat(userName, characterName, jsonData) {
    /**
     * Converts the chat data to suitable format.
     * @param {object} history Imported chat data
     * @returns {object[]} Converted chat data
     */
    function convert(history) {
        const starter = {
            chat_metadata: {},
            user_name: 'unused',
            character_name: 'unused',
        };

        const historyData = history.msgs.map((msg) => ({
            name: msg.src.is_human ? userName : characterName,
            is_user: msg.src.is_human,
            send_date: new Date().toISOString(),
            mes: msg.text,
            extra: {},
        }));

        return [starter, ...historyData];
    }

    return (jsonData.histories.histories ?? []).map(history => convert(history).map(obj => JSON.stringify(obj)).join('\n'));
}

/**
 * Imports a chat from Kobold Lite format.
 * @param {string} _userName User name
 * @param {string} _characterName Character name
 * @param {object} data JSON data
 * @returns {string} Chat data
 */
function importKoboldLiteChat(_userName, _characterName, data) {
    const inputToken = '{{[INPUT]}}';
    const outputToken = '{{[OUTPUT]}}';

    /** @type {function(string): object} */
    function processKoboldMessage(msg) {
        const isUser = msg.includes(inputToken);
        return {
            name: isUser ? userName : characterName,
            is_user: isUser,
            mes: msg.replaceAll(inputToken, '').replaceAll(outputToken, '').trim(),
            send_date: new Date().toISOString(),
            extra: {},
        };
    }

    // Create the header
    const userName = String(data.savedsettings.chatname);
    const characterName = String(data.savedsettings.chatopponent).split('||$||')[0];
    const header = {
        chat_metadata: {},
        user_name: 'unused',
        character_name: 'unused',
    };
    // Format messages
    const formattedMessages = data.actions.map(processKoboldMessage);
    // Add prompt if available
    if (data.prompt) {
        formattedMessages.unshift(processKoboldMessage(data.prompt));
    }
    // Combine header and messages
    const chatData = [header, ...formattedMessages];
    return chatData.map(obj => JSON.stringify(obj)).join('\n');
}

function parseChatRecord(line, lineNumber) {
    if (!line.trim()) return;
    const record = tryParse(line);
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
        throw new Error(`Invalid chat record at line ${lineNumber}`);
    }
    return record;
}

/**
 * Flattens `msg` and `swipes` data from Chub Chat format.
 * Only changes enough to make it compatible with the standard chat serialization format.
 * @param {string} userName User name
 * @param {string} characterName Character name
 * @param {string[]} lines serialised JSONL data
 * @returns {string} Converted data
 */
function flattenChubChat(userName, characterName, lines) {
    function flattenSwipe(swipe) {
        return swipe?.message ?? swipe;
    }

    function convert(line, index) {
        const lineData = parseChatRecord(line, index + 1);
        if (!lineData) return line;

        if (lineData.mes && lineData.mes.message) {
            lineData.mes = lineData?.mes.message;
        }

        if (lineData?.swipes && Array.isArray(lineData.swipes)) {
            lineData.swipes = lineData.swipes.map(swipe => flattenSwipe(swipe));
        }

        return JSON.stringify(lineData);
    }

    return (lines ?? []).map(convert).join('\n');
}

/**
 * Removes stored /inject filters from the metadata header of a JSONL chat file.
 * The injections themselves are kept; an imported chat starts without filters
 * until they are set again by running /inject in this installation.
 * @param {string} data JSONL chat file contents
 * @returns {string} Chat file contents without stored inject filters
 */
export function removeInjectFilters(data) {
    const newlineIndex = data.indexOf('\n');
    const headerLine = newlineIndex === -1 ? data : data.slice(0, newlineIndex);
    const rest = newlineIndex === -1 ? '' : data.slice(newlineIndex);
    const header = tryParse(headerLine);
    const injects = header?.chat_metadata?.script_injects;

    if (!_.isPlainObject(injects)) {
        return data;
    }

    let changed = false;
    for (const inject of Object.values(injects)) {
        if (_.isPlainObject(inject) && Object.hasOwn(inject, 'filter')) {
            delete inject.filter;
            changed = true;
        }
    }

    return changed ? JSON.stringify(header) + rest : data;
}

/**
 * Imports a chat from RisuAI format.
 * @param {string} userName User name
 * @param {string} characterName Character name
 * @param {object} jsonData Imported chat data
 * @returns {string} Chat data
 */
function importRisuChat(userName, characterName, jsonData) {
    /** @type {object[]} */
    const chat = [{
        chat_metadata: {},
        user_name: 'unused',
        character_name: 'unused',
    }];

    for (const message of jsonData.data.message) {
        const isUser = message.role === 'user';
        chat.push({
            name: message.name ?? (isUser ? userName : characterName),
            is_user: isUser,
            send_date: new Date(Number(message.time ?? Date.now())).toISOString(),
            mes: message.data ?? '',
            extra: {},
        });
    }

    return chat.map(obj => JSON.stringify(obj)).join('\n');
}

/**
 * Checks if the chat being saved has the same integrity as the one being loaded.
 * @param {string} filePath Path to the chat file
 * @param {string} integritySlug Integrity slug
 * @param {import('node:fs').BigIntStats | undefined} before File observed before the header read
 * @returns {Promise<boolean>} Whether the chat is intact
 */
async function checkChatIntegrity(filePath, integritySlug, before) {
    if (!before || before.size === 0n) {
        return true;
    }

    // Parse the first line of the chat file as JSON. Strip a UTF-8 BOM an external editor may have added.
    const firstLine = await readFirstLine(filePath);
    const jsonData = tryParse(String(firstLine ?? '').replace(/^\uFEFF/, ''));

    // If the first line of a non-empty file is not a JSON object, the file may be corrupted or truncated.
    // Fail the check so the client asks for an explicit overwrite confirmation instead of silently losing data.
    if (typeof jsonData !== 'object' || jsonData === null || Array.isArray(jsonData)) {
        console.warn(`File "${filePath}" is not empty, but its first line could not be parsed as a chat header. Overwriting it requires an explicit confirmation.`);
        return false;
    }

    const chatIntegrity = jsonData?.chat_metadata?.integrity;

    // If the chat has no integrity metadata, assume it's intact (legacy chats created before integrity checks existed)
    if (!chatIntegrity) {
        console.debug(`File "${filePath}" does not have integrity metadata matching "${integritySlug}". The integrity validation has been skipped.`);
        return true;
    }

    // Check if the integrity matches
    return chatIntegrity === integritySlug;
}

/**
 * @typedef {Object} ChatInfo
 * @property {string} [file_id] - The name of the chat file (without extension)
 * @property {string} [file_name] - The name of the chat file (with extension)
 * @property {string} [file_size] - The size of the chat file in a human-readable format
 * @property {number} [chat_items] - The number of chat items in the file
 * @property {boolean} [is_empty] - Whether the file has no messages, at most the header with the chat details
 * @property {string} [mes] - The last message in the chat
 * @property {number|string} [last_mes] - The timestamp of the last message
 * @property {object} [chat_metadata] - Additional chat metadata
 * @property {boolean} [match] - Whether the chat matches the search criteria
 * @property {string} [match_message] - The message that completed the match, if a matcher found one
 */

/**
 * In-process cache for getChatInfo() results, keyed by file path + metadata flag.
 * Only used when no matcher is supplied, because matcher results depend on the query.
 * Shares scans of the same file revision, including concurrent cold reads.
 * @type {Map<string, {revision: string, result: Promise<ChatInfo>}>}
 */
const chatInfoCache = new Map();
const MAX_CHAT_INFO_CACHE_ENTRIES = 2000;

/**
 * Reads the information from a chat file.
 * @param {string} pathToFile - Path to the chat file
 * @param {object} additionalData - Additional data to include in the result
 * @param {boolean} withMetadata - Whether to read chat metadata
 * @param {ChatMatchFunction|null} matcher - Optional function to match messages
 * @returns {Promise<ChatInfo>}
 *
 * @typedef {(textArray: string[]) => boolean} ChatMatchFunction
 */
export async function getChatInfo(pathToFile, additionalData = {}, withMetadata = false, matcher = null) {
    const parsedPath = path.parse(pathToFile);
    const hasMatcher = (typeof matcher === 'function');

    // A chat that is deleted while a scan is running is not an error: treat it like a corrupted chat and move on.
    const chatVanished = () => {
        console.warn('Chat file was deleted while it was being scanned:', pathToFile);
        return { match: false };
    };

    let stats;
    try {
        stats = await fs.promises.stat(pathToFile);
    } catch (error) {
        if (error.code === 'ENOENT') {
            return chatVanished();
        }
        throw error;
    }

    const chatData = {
        match: false,
        file_id: parsedPath.name,
        file_name: parsedPath.base,
        file_size: formatBytes(stats.size),
        chat_items: 0,
        is_empty: true,
        mes: '[The chat is empty]',
        last_mes: stats.mtimeMs,
    };

    if (stats.size === 0) {
        return { ...chatData, ...additionalData };
    }
    if (hasMatcher) {
        return scanChatInfo(pathToFile, stats, withMetadata, true, matcher, { ...chatData, ...additionalData }, chatVanished);
    }

    // Atomic replacements can preserve both length and mtime. Cache only file data,
    // keeping the caller's group/avatar and mutable chat metadata private.
    const cacheKey = `${pathToFile}\u0000${withMetadata ? 1 : 0}`;
    const revision = `${stats.ino}:${stats.ctimeMs}:${stats.mtimeMs}:${stats.size}`;
    let entry = chatInfoCache.get(cacheKey);
    if (entry?.revision !== revision) {
        entry = { revision, result: scanChatInfo(pathToFile, stats, withMetadata, false, null, chatData, chatVanished) };
        chatInfoCache.set(cacheKey, entry);
        if (chatInfoCache.size > MAX_CHAT_INFO_CACHE_ENTRIES) {
            chatInfoCache.delete(chatInfoCache.keys().next().value);
        }
    }
    try {
        const result = await entry.result;
        if (!result.match && chatInfoCache.get(cacheKey) === entry) chatInfoCache.delete(cacheKey);
        const copy = { ...result, ...additionalData };
        if (result.chat_metadata) copy.chat_metadata = structuredClone(result.chat_metadata);
        return copy;
    } catch (error) {
        if (chatInfoCache.get(cacheKey) === entry) chatInfoCache.delete(cacheKey);
        throw error;
    }
}

/**
 * Scans a chat file to fill in the ChatInfo fields.
 * Uses a fast, stream-free path for matcher-less scans (chunked newline count + tail read),
 * falling back to the readline implementation when the tail line cannot be parsed.
 * @param {string} pathToFile Path to the chat file
 * @param {import('node:fs').Stats} stats File stats
 * @param {boolean} withMetadata Whether to read chat metadata
 * @param {boolean} hasMatcher Whether a matcher function is in use
 * @param {ChatMatchFunction|null} matcher Matcher function
 * @param {ChatInfo} chatData The result object to fill
 * @param {() => ChatInfo} chatVanished Factory for the vanished-file result
 * @returns {Promise<ChatInfo>}
 */
async function scanChatInfo(pathToFile, stats, withMetadata, hasMatcher, matcher, chatData, chatVanished) {
    // Fast path: no matcher and no metadata needed. Count newlines with chunked reads and
    // parse only the tail. Avoids readline's per-line overhead on large chats.
    if (!hasMatcher && !withMetadata) {
        try {
            const fast = await readChatInfoFast(pathToFile, stats);
            if (fast) {
                chatData.chat_items = fast.itemCounter - 1;
                chatData.is_empty = fast.itemCounter === 1 && fast.lastJson.mes === undefined;
                chatData.mes = chatData.is_empty ? chatData.mes : (fast.lastJson.mes || '[The message is empty]');
                chatData.last_mes = fast.lastJson.send_date || new Date(Math.round(stats.mtimeMs)).toISOString();
                chatData.match = true;
                return chatData;
            }
        } catch (error) {
            if (error.code === 'ENOENT') {
                return chatVanished();
            }
            // Any other error (or an unparseable tail) falls through to the readline path.
            console.debug(`Fast chat info scan failed for ${pathToFile}, falling back to readline:`, error?.message);
        }
    }

    return new Promise((res, rej) => {
        const fileStream = fs.createReadStream(pathToFile);

        // The file can still disappear between the stat above and the stream opening
        fileStream.on('error', (error) => {
            if (error.code === 'ENOENT') {
                res(chatVanished());
                return;
            }
            rej(error);
        });

        const rl = readline.createInterface({
            input: fileStream,
            crlfDelay: Infinity,
        });

        // readline re-emits input stream errors; without a listener the emit throws
        rl.on('error', (error) => {
            if (error.code === 'ENOENT') {
                res(chatVanished());
                return;
            }
            rej(error);
        });

        let lastLine;
        let itemCounter = 0;
        let hasAnyMatch = false;
        let matchBuffer = [];
        rl.on('line', (line) => {
            if (withMetadata && itemCounter === 0) {
                const jsonData = tryParse(line);
                if (jsonData && _.isObjectLike(jsonData.chat_metadata)) {
                    chatData.chat_metadata = jsonData.chat_metadata;
                }
            }
            // Skip matching if any match was already found
            if (hasMatcher && !hasAnyMatch && itemCounter > 0) {
                const jsonData = tryParse(line);
                if (jsonData) {
                    matchBuffer.push(jsonData.mes || '');
                    if (matcher(matchBuffer)) {
                        hasAnyMatch = true;
                        chatData.match_message = String(jsonData.mes || '');
                        matchBuffer = [];
                    }
                }
            }
            itemCounter++;
            lastLine = line;
        });
        rl.on('close', () => {
            if (lastLine) {
                const jsonData = tryParse(lastLine);
                if (jsonData && (jsonData.name || jsonData.character_name || jsonData.chat_metadata)) {
                    chatData.chat_items = (itemCounter - 1);
                    // A single line is the header, unless it is a message from a file without one
                    chatData.is_empty = itemCounter === 1 && jsonData.mes === undefined;
                    chatData.mes = chatData.is_empty ? chatData.mes : (jsonData.mes || '[The message is empty]');
                    chatData.last_mes = jsonData.send_date || new Date(Math.round(stats.mtimeMs)).toISOString();
                    chatData.match = hasMatcher ? hasAnyMatch : true;

                    res(chatData);
                } else {
                    // The last line is unparseable or lacks known fields (e.g. a truncated write or an external edit).
                    // Resolve a degraded preview from the stat data instead of hiding an otherwise intact chat
                    // from the chat list, search and recents.
                    console.warn('Found an invalid or corrupted last line in a chat file:', pathToFile);
                    // Exclude both the metadata line and the unreadable trailing line.
                    chatData.chat_items = Math.max(itemCounter - 2, 0);
                    chatData.is_empty = false;
                    chatData.mes = '[The message is empty]';
                    chatData.match = hasMatcher ? hasAnyMatch : true;
                    res(chatData);
                }
            } else {
                // The file was truncated after the stat reported a non-zero size; treat it like an empty chat
                res(chatData);
            }
        });
    });
}

/**
 * Fast, matcher-less chat scan: counts newline-separated lines by reading the whole file in
 * chunks (no per-line parsing) and parses only the last non-empty line read from the tail.
 * @param {string} pathToFile Path to the chat file
 * @param {import('node:fs').Stats} stats File stats
 * @returns {Promise<{itemCounter: number, lastJson: object}|null>} Null when the tail cannot be parsed
 */
async function readChatInfoFast(pathToFile, stats) {
    const file = await fs.promises.open(pathToFile, 'r');
    try {
        const totalSize = stats.size;
        const chunkSize = 1 << 20; // 1 MiB
        const buffer = Buffer.allocUnsafe(chunkSize);
        let itemCounter = 0;
        let position = 0;
        let lastByte = -1;
        while (position < totalSize) {
            const toRead = Math.min(chunkSize, totalSize - position);
            const { bytesRead } = await file.read(buffer, 0, toRead, position);
            if (bytesRead <= 0) {
                break;
            }
            // Count separators; a line is counted per '\n', matching readline with crlfDelay.
            // indexOf over a subarray is ~3x faster than a per-byte comparison on large buffers.
            const view = buffer.subarray(0, bytesRead);
            let nl = -1;
            while ((nl = view.indexOf(0x0a, nl + 1)) !== -1) {
                itemCounter++;
            }
            lastByte = buffer[bytesRead - 1];
            position += bytesRead;
        }
        // A trailing line without a final newline still counts as one line (readline emits it).
        if (totalSize > 0 && lastByte !== 0x0a) {
            itemCounter++;
        }

        // Read the tail to parse the last line. Start at 64 KiB and expand if the last line
        // is not fully contained (e.g. a very large final message).
        const tail = await readTailLastLine(file, totalSize, 64 * 1024);
        if (tail === null) {
            return null;
        }
        const jsonData = tryParse(tail);
        if (jsonData && (jsonData.name || jsonData.character_name || jsonData.chat_metadata)) {
            return { itemCounter, lastJson: jsonData };
        }
        return null;
    } finally {
        await file.close().catch(() => { });
    }
}

/**
 * Reads the last line of a file by scanning backwards from the end in progressively larger windows.
 * Matches readline semantics: only a single trailing line terminator (\n or \r\n) is stripped, so a
 * file ending with a blank line yields an empty last line (which then falls back to readline).
 * @param {import('node:fs').promises.FileHandle} file Open file handle
 * @param {number} totalSize Total file size in bytes
 * @param {number} initialWindow Initial window size in bytes
 * @returns {Promise<string|null>} The last non-terminator line, or null if it could not be isolated
 */
async function readTailLastLine(file, totalSize, initialWindow) {
    let window = Math.min(initialWindow, totalSize);
    while (window <= totalSize) {
        const start = Math.max(0, totalSize - window);
        const buf = Buffer.allocUnsafe(totalSize - start);
        const { bytesRead } = await file.read(buf, 0, buf.length, start);
        let end = bytesRead;
        // Strip exactly one trailing line terminator (\n or \r\n) to match readline's last line.
        if (end > 0 && buf[end - 1] === 0x0a) {
            end--;
            if (end > 0 && buf[end - 1] === 0x0d) {
                end--;
            }
        }
        // Find the start of the last line (previous '\n').
        let lineStart = end;
        while (lineStart > 0 && buf[lineStart - 1] !== 0x0a) {
            lineStart--;
        }
        // If we reached the start of our window without finding a newline and the window does not
        // cover the whole file, the last line is longer than the window: expand and retry.
        if (lineStart === 0 && start > 0) {
            window *= 2;
            continue;
        }
        return buf.toString('utf8', lineStart, end);
    }
    return null;
}

export const router = express.Router();

// https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Error
class IntegrityMismatchError extends Error {
    constructor(...params) {
        // Pass remaining arguments (including vendor specific ones) to parent constructor
        super(...params);
        // Maintains proper stack trace for where our error was thrown (non-standard)
        if (Error.captureStackTrace) {
            Error.captureStackTrace(this, IntegrityMismatchError);
        }
        this.date = new Date();
    }
}

class BackgroundConflictError extends IntegrityMismatchError {}
class VersionConflictError extends IntegrityMismatchError {}

// A missing precondition is creation-only for older clients. Never turn a
// versioned update into a creation after another tab renamed/deleted the file.
function matchesVersion(current, expected) {
    return current === null ? expected === undefined || expected === 'new' : current === expected;
}

function versionConflict(response) {
    return response.status(409).send({ error: 'version_conflict' });
}

/**
 * Tries to save the chat data to a file, performing an integrity check if required.
 * @param {Array} chatData The chat array to save.
 * @param {string} filePath Target file path for the data.
 * @param {boolean} skipIntegrityCheck If undefined, the chat's integrity will not be checked.
 * @param {string} handle The users handle, passed to getBackupFunction.
 * @param {string} cardName Passed to backupChat.
 * @param {string} backupDirectory Passed to backupChat.
 * @param {string|boolean} [progressId] Active stream identifier, or the new-chat flag for non-streaming callers.
 * @param {{version?: string, background?: object, user?: object}} [options] Single-chat write precondition.
 */
export async function trySaveChat(chatData, filePath, skipIntegrityCheck = false, handle, cardName, backupDirectory, progressId = undefined, options = {}) {
    if (typeof progressId === 'boolean') {
        options = { ...options, isNewChat: progressId };
        progressId = undefined;
    }
    const result = await writeChat(chatData, filePath, skipIntegrityCheck, handle, cardName, backupDirectory, progressId, options);
    return result.integrity;
}

async function writeChat(chatData, filePath, skipIntegrityCheck, handle, cardName, backupDirectory, progressId, { version, background, user, group = false, isNewChat = false }) {
    const doIntegrityCheck = (checkIntegrity && !skipIntegrityCheck);
    const chatIntegritySlug = doIntegrityCheck ? chatData?.[0]?.chat_metadata?.integrity : undefined;

    // The first-line stream can still read the old inode after another save replaces it.
    const before = fs.statSync(filePath, { bigint: true, throwIfNoEntry: false });
    const valid = !doIntegrityCheck || await checkChatIntegrity(filePath, chatIntegritySlug, before);
    // No await from here through the atomic replacement and receipt. Even
    // force, missing integrity and background writes must compare versions.
    const after = fs.statSync(filePath, { bigint: true, throwIfNoEntry: false });
    const current = chatFileVersion(filePath);
    const save = !group && !background && prepareForegroundSave(filePath, chatData, progressId, user);
    if (save?.acknowledged) return { integrity: save.acknowledged, version: current };
    // The header read ignores metadata-only changes. Keep the stricter client
    // version precondition independent, including for forced and background saves.
    if (before?.dev !== after?.dev || before?.ino !== after?.ino || before?.mtimeNs !== after?.mtimeNs || before?.size !== after?.size) {
        const Mismatch = !group && !matchesVersion(current, version) ? VersionConflictError : IntegrityMismatchError;
        throw new Mismatch('Chat integrity check failed: the file changed during the integrity check.');
    }
    if (!group && !matchesVersion(current, version)) {
        throw new VersionConflictError('Chat integrity check failed: version conflict.');
    }
    if (!valid || save?.stale) {
        const Mismatch = save?.stale ? BackgroundConflictError : IntegrityMismatchError;
        throw new Mismatch(`Chat integrity check failed for "${filePath}". The expected integrity slug was "${chatIntegritySlug}".`);
    }
    // A chat the client just started must not replace a file that already has messages: the client never loaded them.
    if (doIntegrityCheck && isNewChat && current && fs.readFileSync(filePath, 'utf8').split('\n').filter(line => line.trim()).length > 1) {
        throw new IntegrityMismatchError(`Chat integrity check failed for "${filePath}". A new chat would replace an existing chat.`);
    }

    if (save?.integrity) {
        const header = chatData[0];
        chatData = [{ ...header, chat_metadata: { ...header.chat_metadata, integrity: save.integrity } }, ...chatData.slice(1)];
    }
    const jsonlData = chatData.map(m => JSON.stringify(m)).join('\n');
    const committedJob = background ?? (save?.integrity ? save.job : undefined);
    // Snapshot a confirmed overwrite before replacing the file, outside the backup throttle.
    if (skipIntegrityCheck && !background && current && isBackupEnabled) {
        const previousContent = fs.readFileSync(filePath, 'utf8');
        if (previousContent) {
            backupChat(backupDirectory, cardName, previousContent, 'chat_pre_overwrite_');
        }
    }
    prepareJobCommit(committedJob, jsonlData);
    tryWriteFileSync(filePath, jsonlData);
    const committed = group ? undefined : chatFileVersion(filePath);
    // Carry receipts from the verified pre-write version, not the header stat snapshot.
    if (!group) recordEffects(user, filePath, chatData, current, committed, committedJob);
    checkpointJob(committedJob, 'saved', committed);
    foregroundSaved(save);
    if (!group && !committedJob) notifyBackgroundChange(user);
    // The throttled trailing call may run after a later save, so the backup clones whatever is current on disk.
    // Content only moves forward, and a deleted file makes backupChat fall back to the serialized data above.
    getBackupFunction(handle, cardName)(backupDirectory, cardName, jsonlData, CHAT_BACKUPS_PREFIX, filePath);
    return { integrity: save?.integrity, version: committed };
}

// A delta only changes the transport. Reconstruct the same snapshot used by
// full saves, including the normal integrity, background and backup hooks.
async function expandChatDelta(file, version, delta) {
    const record = value => value && typeof value === 'object' && !Array.isArray(value);
    const { header, baseCount, start, remove, insert, digest } = delta ?? {};
    if (!record(header) || !record(header.chat_metadata) || !Number.isSafeInteger(baseCount) || baseCount < 1
        || !Number.isSafeInteger(start) || start < 0 || start > baseCount
        || !Number.isSafeInteger(remove) || remove < 0 || remove > 64 || remove > baseCount - start
        || !Array.isArray(insert) || insert.length > 64 || !insert.every(record)
        || typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) return;
    if (!version || version === 'new' || chatFileVersion(file) !== version) throw new VersionConflictError();
    const history = await readChatData(file);
    if (chatFileVersion(file) !== version || history.length !== baseCount + 1) throw new VersionConflictError();
    history.splice(start + 1, remove, ...insert);
    history[0] = header;
    // Match chatSnapshot in public/script.js. The integrity slug is checked
    // separately by writeChat and can rotate on background completion.
    const snapshot = JSON.stringify([{ ...header.chat_metadata, integrity: undefined }, history.slice(1)]);
    if (crypto.createHash('sha256').update(snapshot).digest('hex') !== digest) throw new VersionConflictError();
    return history;
}

router.post('/save', validateAvatarUrlMiddleware, async function (request, response) {
    try {
        const handle = request.user.profile.handle;
        const cardName = String(request.body.avatar_url).replace('.png', '');
        let chatData = request.body.chat;
        const chatFileName = `${String(request.body.file_name)}.jsonl`;
        const chatFilePath = path.join(request.user.directories.chats, cardName, sanitize(chatFileName));
        if (!isPathUnderParent(request.user.directories.chats, chatFilePath)) {
            return response.sendStatus(400);
        }

        if (request.body.delta !== undefined) {
            if (chatData !== undefined || request.body.progressId || request.body.force) return response.status(400).send({ error: 'invalid_delta' });
            chatData = await expandChatDelta(chatFilePath, request.body.version, request.body.delta);
            if (!chatData) return response.status(400).send({ error: 'invalid_delta' });
        }
        if (Array.isArray(chatData)) {
            try {
                const result = await writeChat(chatData, chatFilePath, request.body.force, handle, cardName, request.user.directories.backups, request.body.progressId, { version: request.body.version, user: request.user, isNewChat: request.body.new_chat });
                return response.send({ ok: true, ...result });
            } catch (error) {
                if (error instanceof IntegrityMismatchError && isStaleBackgroundSave(chatFilePath, chatData)) {
                    return response.status(409).send({ error: 'background_saved' });
                }
                if (error instanceof VersionConflictError) return versionConflict(response);
                if (error instanceof BackgroundConflictError) {
                    return response.status(409).send({ error: 'background_conflict' });
                }
                throw error;
            }
        } else {
            return response.status(400).send({ error: 'The request\'s body.chat is not an array.' });
        }
    } catch (error) {
        if (error instanceof VersionConflictError) return versionConflict(response);
        if (error instanceof IntegrityMismatchError) {
            console.error(error.message);
            return response.status(400).send({ error: 'integrity' });
        }
        console.error(error);
        return response.status(500).send({ error: 'An error has occurred, see the console logs for more information.' });
    }
});

/**
 * Gets the chat as an object.
 * @param {string} chatFilePath The full chat file path.
 * @returns {Array} [] if the file is missing or empty. Throws if the file or any of its lines cannot be read.
 */
export function getChatData(chatFilePath) {
    try {
        return parseChatData(fs.readFileSync(chatFilePath, 'utf8'));
    } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
        return [];
    }
}

// Keep request handlers non-blocking without changing the synchronous public helper.
async function readChatData(chatFilePath) {
    try {
        return parseChatData(await fs.promises.readFile(chatFilePath, 'utf8'));
    } catch (error) {
        if (error?.code !== 'ENOENT') throw error;
        return [];
    }
}

function parseChatData(chatJSON) {
    // A partial load can later be saved over the original chat.
    const chatData = [];
    let lineNumber = 0;
    for (const line of chatJSON.replace(/^\uFEFF/, '').split('\n')) {
        const parsedLine = parseChatRecord(line, ++lineNumber);
        if (parsedLine) chatData.push(parsedLine);
    }
    return chatData;
}

router.post('/get', validateAvatarUrlMiddleware, async function (request, response) {
    if (!request.body?.avatar_url || !request.body.file_name) {
        return response.sendStatus(400);
    }
    try {
        const dirName = String(request.body.avatar_url).replace('.png', '');
        const directoryPath = path.join(request.user.directories.chats, dirName);
        if (!isPathUnderParent(request.user.directories.chats, directoryPath)) {
            return response.sendStatus(400);
        }
        response.set('X-ST-Chat-Delta', 'splice-v1');
        const chatDirExists = fs.existsSync(directoryPath);

        //if no chat dir for the character is found, make one with the character name
        if (!chatDirExists) {
            fs.mkdirSync(directoryPath);
            return response.set('X-ST-Chat-Version', 'new').send([]);
        }

        const chatFileName = `${String(request.body.file_name)}.jsonl`;
        const chatFilePath = path.join(directoryPath, sanitize(chatFileName));

        // Never attach a newer version to bytes read from an old inode.
        for (let attempt = 0; attempt < 3; attempt++) {
            const version = chatFileVersion(chatFilePath);
            const data = await readChatData(chatFilePath);
            if (version === chatFileVersion(chatFilePath)) {
                return response.set('X-ST-Chat-Version', version ?? 'new').send(data);
            }
        }
        return versionConflict(response);
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

router.post('/rename', validateAvatarUrlMiddleware, async function (request, response) {
    try {
        if (!request.body || !request.body.original_file || !request.body.renamed_file) {
            return response.sendStatus(400);
        }

        const pathToFolder = request.body.is_group
            ? request.user.directories.groupChats
            : path.join(request.user.directories.chats, String(request.body.avatar_url).replace('.png', ''));
        if (!request.body.is_group && !isPathUnderParent(request.user.directories.chats, pathToFolder)) {
            return response.sendStatus(400);
        }
        const pathToOriginalFile = path.join(pathToFolder, sanitize(request.body.original_file));
        const pathToRenamedFile = path.join(pathToFolder, sanitize(request.body.renamed_file));
        const sanitizedFileName = path.parse(pathToRenamedFile).name;
        console.debug('Old chat name', pathToOriginalFile);
        console.debug('New chat name', pathToRenamedFile);

        if (!request.body.is_group && (!request.body.version || chatFileVersion(pathToOriginalFile) !== request.body.version)) {
            return versionConflict(response);
        }
        if (!fs.existsSync(pathToOriginalFile) || fs.existsSync(pathToRenamedFile)) {
            console.error('Either Source or Destination files are not available');
            return response.status(400).send({ error: true });
        }

        // Defense in depth: neither the source nor the destination may resolve outside
        // the chat folder (sanitize() already strips separators). Prevents an accidental
        // unlink of a non-chat file if a crafted name ever slips through.
        if (!isPathUnderParent(pathToFolder, pathToOriginalFile) || !isPathUnderParent(pathToFolder, pathToRenamedFile)) {
            console.error('Refusing to rename chat file outside the chat directory');
            return response.status(400).send({ error: true });
        }

        fs.copyFileSync(pathToOriginalFile, pathToRenamedFile, fs.constants.COPYFILE_EXCL);
        fs.unlinkSync(pathToOriginalFile);
        console.info('Successfully renamed chat file.');
        const version = request.body.is_group ? undefined : chatFileVersion(pathToRenamedFile);
        return response.send({ ok: true, sanitizedFileName, version });
    } catch (error) {
        console.error('Error renaming chat file:', error);
        return response.status(500).send({ error: true });
    }
});

router.post('/delete', validateAvatarUrlMiddleware, function (request, response) {
    try {
        if (!path.extname(request.body.chatfile)) {
            request.body.chatfile += '.jsonl';
        }

        const dirName = String(request.body.avatar_url).replace('.png', '');
        const chatFileName = String(request.body.chatfile);
        const chatFilePath = path.join(request.user.directories.chats, dirName, sanitize(chatFileName));
        if (!isPathUnderParent(request.user.directories.chats, chatFilePath)) {
            return response.sendStatus(400);
        }
        if (!request.body.version || chatFileVersion(chatFilePath) !== request.body.version) return versionConflict(response);
        //Return success if the file was deleted.
        if (tryDeleteFile(chatFilePath)) {
            removeBackupFunction(request.user.profile.handle, dirName);
            return response.send({ ok: true });
        } else {
            console.error('The chat file was not deleted.');
            return response.sendStatus(400);
        }
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

router.post('/export', validateAvatarUrlMiddleware, async function (request, response) {
    if (!request.body.file || (!request.body.avatar_url && request.body.is_group === false)) {
        return response.sendStatus(400);
    }
    const pathToFolder = request.body.is_group
        ? request.user.directories.groupChats
        : path.join(request.user.directories.chats, String(request.body.avatar_url).replace('.png', ''));
    const filename = path.join(pathToFolder, sanitize(request.body.file));
    if (!request.body.is_group && !isPathUnderParent(request.user.directories.chats, filename)) {
        return response.sendStatus(400);
    }
    let exportfilename = request.body.exportfilename;
    if (!fs.existsSync(filename)) {
        const errorMessage = {
            message: `Could not find JSONL file to export. Source chat file: ${filename}.`,
        };
        console.error(errorMessage.message);
        return response.status(404).json(errorMessage);
    }
    try {
        // Short path for JSONL files
        if (request.body.format === 'jsonl') {
            try {
                const rawFile = await fs.promises.readFile(filename, 'utf8');
                const successMessage = {
                    message: `Chat saved to ${exportfilename}`,
                    result: rawFile,
                };

                console.info(`Chat exported as ${exportfilename}`);
                return response.status(200).json(successMessage);
            } catch (err) {
                console.error(err);
                const errorMessage = {
                    message: `Could not read JSONL file to export. Source chat file: ${filename}.`,
                };
                console.error(errorMessage.message);
                return response.status(500).json(errorMessage);
            }
        }

        const readStream = fs.createReadStream(filename);
        const rl = readline.createInterface({
            input: readStream,
        });
        // Collect chunks and join once instead of repeated string concatenation,
        // which is O(n^2) for long exported chats.
        /** @type {string[]} */
        const chunks = [];
        try {
            for await (const line of rl) {
                if (!line.trim()) continue;
                const data = JSON.parse(line.replace(/^\uFEFF/, ''));
                if (data.is_system || !data.mes) continue;
                const message = (data?.extra?.display_text || data.mes).replace(/\r?\n/g, '\n');
                chunks.push(`${data.name}: ${message}\n\n`);
            }
        } finally {
            readStream.destroy();
        }
        console.info(`Chat exported as ${exportfilename}`);
        return response.status(200).json({ message: `Chat saved to ${exportfilename}`, result: chunks.join('') });
    } catch (err) {
        console.error('chat export failed.', err);
        return response.sendStatus(400);
    }
});

function importedChatName(directory, base) {
    const name = getUniqueName(base, candidate => fs.existsSync(path.join(directory, `${candidate}.jsonl`)), { startIndex: 0 });
    if (!name) throw new Error('Could not allocate an imported chat name');
    return name;
}

router.post('/group/import', async function (request, response) {
    if (!request.file) return response.sendStatus(400);
    const pathToUpload = path.join(request.file.destination, request.file.filename);
    try {
        const data = await fs.promises.readFile(pathToUpload, 'utf8');
        if (!parseChatData(data).length) return response.sendStatus(400);
        const chatname = importedChatName(request.user.directories.groupChats, humanizedDateTime());
        const pathToNewFile = path.join(request.user.directories.groupChats, `${chatname}.jsonl`);
        const importedData = removeInjectFilters(data.trimStart());
        if (importedData !== data) {
            writeFileAtomicSync(pathToUpload, importedData, 'utf8');
        }
        fs.copyFileSync(pathToUpload, pathToNewFile, fs.constants.COPYFILE_EXCL);
        return response.send({ res: chatname });
    } catch (error) {
        console.error(error);
        return response.send({ error: true });
    } finally {
        fs.rmSync(pathToUpload, { force: true });
    }
});

router.post('/import', validateAvatarUrlMiddleware, function (request, response) {
    if (!request.body) return response.sendStatus(400);

    const format = request.body.file_type;
    const avatarUrl = (request.body.avatar_url).replace('.png', '');
    const characterName = sanitize(request.body.character_name) || 'Character';
    const userName = sanitize(request.body.user_name) || 'User';
    const fileNames = [];

    if (!request.file) {
        return response.sendStatus(400);
    }

    const directoryPath = path.join(request.user.directories.chats, avatarUrl);
    if (!isPathUnderParent(request.user.directories.chats, directoryPath)) {
        return response.sendStatus(400);
    }

    const pathToUpload = path.join(request.file.destination, request.file.filename);
    try {
        const data = fs.readFileSync(pathToUpload, 'utf8').replace(/^\uFEFF/, '');
        const saveImportedChat = (chat) => {
            const base = `${characterName} - ${humanizedDateTime()} imported`;
            const fileName = `${importedChatName(directoryPath, base)}.jsonl`;
            writeFileAtomicSync(path.join(directoryPath, fileName), chat, 'utf8');
            fileNames.push(fileName);
        };

        if (format === 'json') {
            const jsonData = JSON.parse(data);

            /** @type {function(string, string, object): string|string[]} */
            let importFunc;

            if (jsonData.savedsettings !== undefined) { // Kobold Lite format
                importFunc = importKoboldLiteChat;
            } else if (jsonData.histories !== undefined) { // CAI Tools format
                importFunc = importCAIChat;
            } else if (Array.isArray(jsonData.data_visible)) { // oobabooga's format
                importFunc = importOobaChat;
            } else if (Array.isArray(jsonData.messages)) { // Agnai's format
                importFunc = importAgnaiChat;
            } else if (jsonData.type === 'risuChat') { // RisuAI format
                importFunc = importRisuChat;
            } else { // Unknown format
                console.error('Incorrect chat format .json');
                return response.send({ error: true });
            }

            const chat = importFunc(userName, characterName, jsonData);
            if (Array.isArray(chat)) chat.forEach(saveImportedChat);
            else saveImportedChat(chat);

            return response.send({ res: true, fileNames });
        }

        if (format === 'jsonl') {
            const importedData = removeInjectFilters(data);
            let lines = importedData.split('\n');
            const header = lines[0];

            const jsonData = JSON.parse(header);

            if (!(jsonData.user_name !== undefined || jsonData.name !== undefined || jsonData.chat_metadata !== undefined)) {
                console.error('Incorrect chat format .jsonl');
                return response.send({ error: true });
            }

            // Validate all rows before publishing the imported chat.
            saveImportedChat(flattenChubChat(userName, characterName, lines));
            return response.send({ res: true, fileNames });
        }
        return response.sendStatus(400);
    } catch (error) {
        console.error(error);
        return response.send({ error: true });
    } finally {
        fs.rmSync(pathToUpload, { force: true });
    }
});

router.post('/group/get', async (request, response) => {
    if (!request.body || !request.body.id) {
        return response.sendStatus(400);
    }

    const id = request.body.id;
    const chatFilePath = path.join(request.user.directories.groupChats, sanitize(`${id}.jsonl`));

    try {
        return response.send(await readChatData(chatFilePath));
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

router.post('/group/info', async (request, response) => {
    try {
        if (!request.body || !request.body.id) {
            return response.sendStatus(400);
        }

        const id = request.body.id;
        const chatFilePath = path.join(request.user.directories.groupChats, sanitize(`${id}.jsonl`));

        const chatInfo = await getChatInfo(chatFilePath);
        return response.send(chatInfo);
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

router.post('/group/delete', (request, response) => {
    try {
        if (!request.body || !request.body.id) {
            return response.sendStatus(400);
        }

        const id = request.body.id;
        const chatFilePath = path.join(request.user.directories.groupChats, sanitize(`${id}.jsonl`));

        //Return success if the file was deleted.
        if (tryDeleteFile(chatFilePath)) {
            removeBackupFunction(request.user.profile.handle, String(id));
            return response.send({ ok: true });
        } else {
            console.error('The group chat file was not deleted.');
            return response.sendStatus(400);
        }
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});

router.post('/group/save', async function (request, response) {
    try {
        if (!request.body || !request.body.id) {
            return response.sendStatus(400);
        }

        const id = request.body.id;
        const handle = request.user.profile.handle;
        const chatFilePath = path.join(request.user.directories.groupChats, sanitize(`${id}.jsonl`));
        const chatData = request.body.chat;

        if (Array.isArray(chatData)) {
            await writeChat(chatData, chatFilePath, request.body.force, handle, String(id), request.user.directories.backups, undefined, { group: true, isNewChat: request.body.new_chat });
            return response.send({ ok: true });
        } else {
            return response.status(400).send({ error: 'The request\'s body.chat is not an array.' });
        }
    } catch (error) {
        if (error instanceof IntegrityMismatchError) {
            console.error(error.message);
            return response.status(400).send({ error: 'integrity' });
        }
        console.error(error);
        return response.status(500).send({ error: 'An error has occurred, see the console logs for more information.' });
    }
});

router.post('/search', validateAvatarUrlMiddleware, async function (request, response) {
    try {
        const { query, avatar_url, group_id, all, max } = request.body;

        /** @type {Partial<ChatFile>[]} */
        let chatFiles = [];

        if (all) {
            // Every chat of the user, latest first
            chatFiles = (await listAllChatFiles(request.user.directories)).sort((a, b) => b.mtime - a.mtime);
        } else if (group_id) {
            // Find group's chat IDs first
            const groupDir = path.join(request.user.directories.groups);
            const groupFiles = (await fs.promises.readdir(groupDir))
                .filter(file => path.extname(file) === '.json');

            let targetGroup;
            for (const groupFile of groupFiles) {
                try {
                    const groupData = JSON.parse(await fs.promises.readFile(path.join(groupDir, groupFile), 'utf8'));
                    if (groupData.id === group_id) {
                        targetGroup = groupData;
                        break;
                    }
                } catch (error) {
                    console.warn(groupFile, 'group file is corrupted:', error);
                }
            }

            if (!Array.isArray(targetGroup?.chats)) {
                return response.send([]);
            }

            // Find group chat files for given group ID
            const groupChatsDir = path.join(request.user.directories.groupChats);
            chatFiles = targetGroup.chats
                .map(chatId => ({ filePath: path.join(groupChatsDir, sanitize(`${chatId}.jsonl`)) }))
                .filter(({ filePath }) => fs.existsSync(filePath));
        } else {
            // Regular character chat directory
            const character_name = sanitizeFileName(String(avatar_url ?? '').replace('.png', ''));
            const directoryPath = path.join(request.user.directories.chats, character_name);

            if (!character_name || !fs.existsSync(directoryPath)) {
                return response.send([]);
            }

            chatFiles = fs.readdirSync(directoryPath)
                .filter(file => path.extname(file) === '.jsonl')
                .map(fileName => ({ filePath: path.join(directoryPath, fileName) }));
        }

        /**
         * @type {SearchChatResult[]}
         * @typedef {object} SearchChatResult
         * @property {string} [file_name] - The name of the chat file
         * @property {string} [file_size] - The size of the chat file in a human-readable format
         * @property {number} [message_count] - The number of messages in the chat
         * @property {number|string} [last_mes] - The timestamp of the last message
         * @property {boolean} [is_empty] - Whether the chat has no messages
         * @property {string} [preview_message] - A preview of the last message
         * @property {string} [match_message] - An excerpt of the message that matched the query, if one did
         * @property {string} [avatar] - The avatar of the character the chat belongs to, when searching all chats
         * @property {string} [group] - The ID of the group the chat belongs to, when searching all chats
         */
        const results = [];

        /** @type {string[]} */
        const fragments = query ? query.trim().toLowerCase().split(/\s+/).filter(x => x) : [];

        /**
         * Creates a matcher for one chat. The terms may be spread over several messages, and the matcher is called
         * again for every message added, so it remembers the terms it still has to find and only reads the last one.
         * @returns {ChatMatchFunction}
         */
        const createTextMatcher = () => {
            let missing = fragments;
            return (textArray) => {
                const text = String(textArray.at(-1) ?? '').toLowerCase();
                missing = missing.filter(fragment => !text.includes(fragment));
                return missing.length === 0;
            };
        };

        const limit = Number(max) > 0 ? Number(max) : Number.MAX_SAFE_INTEGER;

        for (const { filePath, pngFile, groupId } of chatFiles) {
            if (results.length >= limit) {
                break;
            }

            const version = group_id || groupId ? undefined : chatFileVersion(filePath);
            const matcher = query ? createTextMatcher() : null;
            const chatInfo = await getChatInfo(filePath, {}, false, matcher);
            const hasMatch = chatInfo.match || createTextMatcher()([chatInfo.file_id ?? '']);

            // Skip corrupted or invalid chat files
            if (!chatInfo.file_name) {
                continue;
            }

            // Empty chats without a file name match are skipped when searching with a query
            if (query && chatInfo.chat_items === 0 && !hasMatch) {
                continue;
            }

            // If no search query or a match was found, include the chat in results
            if (!query || hasMatch) {
                results.push({
                    file_name: chatInfo.file_id,
                    version,
                    file_size: chatInfo.file_size,
                    message_count: chatInfo.chat_items,
                    is_empty: chatInfo.is_empty,
                    last_mes: chatInfo.last_mes,
                    preview_message: getPreviewMessage(chatInfo.mes),
                    match_message: chatInfo.match_message ? getMatchPreview(chatInfo.match_message, fragments) : undefined,
                    avatar: pngFile,
                    group: groupId,
                });
            }
        }

        return response.send(results);
    } catch (error) {
        console.error('Chat search error:', error);
        return response.status(500).json({ error: 'Search failed' });
    }
});

router.post('/recent', async function (request, response) {
    try {
        /** @type {import('../../public/scripts/welcome-screen.js').PinnedChat[]} */
        const pinnedChats = Array.isArray(request.body.pinned) ? request.body.pinned : [];
        const allChatFiles = await listAllChatFiles(request.user.directories);

        const max = parseInt(request.body.max ?? Number.MAX_SAFE_INTEGER) + pinnedChats.length;
        const isPinned = (/** @type {ChatFile} */ chatFile) => pinnedChats.some(p => p.file_name === path.basename(chatFile.filePath) && (p.avatar === chatFile.pngFile || p.group === chatFile.groupId));
        const recentChats = allChatFiles.sort((a, b) => {
            const isAPinned = isPinned(a);
            const isBPinned = isPinned(b);

            if (isAPinned && !isBPinned) return -1;
            if (!isAPinned && isBPinned) return 1;

            return b.mtime - a.mtime;
        }).slice(0, max);
        const jsonFilesPromise = recentChats.map((file) => {
            const withMetadata = !!request.body.metadata;
            return file.groupId
                ? getChatInfo(file.filePath, { group: file.groupId }, withMetadata)
                : getChatInfo(file.filePath, { avatar: file.pngFile, version: chatFileVersion(file.filePath) }, withMetadata);
        });

        const chatData = (await Promise.allSettled(jsonFilesPromise)).filter(x => x.status === 'fulfilled').map(x => x.value);
        const validFiles = chatData.filter(i => i.file_name);

        return response.send(validFiles);
    } catch (error) {
        console.error(error);
        return response.sendStatus(500);
    }
});
