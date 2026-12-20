import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { createExtensionServices } from '../../public/scripts/extension-services.js';
import { createRuntimeScheduler } from '../../public/scripts/util/runtime-scheduler.js';

// Trusted catalog. No client-provided JS, path, digest, owner, price or endpoint.
const jobs = new Map([
    ['chat', ['chat.read']],
    ['book', ['book.read']],
    ['save', ['private.write']],
    ['ping', ['network.send']],
    ['model', ['model.use', 'budget.spend', 'network.send', 'private.write']],
    ['later', ['background.run', 'private.write']],
]);
const reads = ['chat.read', 'book.read'];
const catalog = new Map([
    ['notes-1', { owner: 'notes', version: 1, tag: 1, rights: reads, hash: 'f94095c05d84f75946c00adcbd56855137fba259238ca1163a4e53d47edd7c14' }],
    ['notes-2', { owner: 'notes', version: 2, tag: 2, rights: [...new Set([...jobs.values()].flat())], hash: 'e74ada9c6cfbec67eb819683f4b986c2073534300f31cc67ac8f782216453bed' }],
    ['reader-1', { owner: 'reader', version: 1, tag: 3, rights: reads, hash: '902c0d3c663e29e6a98c23d50364dc0321069fde2fa8280cc28def2ef2abb104' }],
]);
const limit = 2;
const lifetime = 60_000;
export const receiptLimit = 64;
class Denial extends Error {}
function check(condition, code) {
    if (!condition) throw new Denial(code);
}
function exact(value, keys) {
    return value && typeof value === 'object' && !Array.isArray(value)
        && Object.keys(value).length === keys.length && keys.every(k => Object.hasOwn(value, k));
}

// (import "cap" "ask" (func $ask (param i32 i32) (result i32)))
// (func (export "run") (param i32) (result i32) i32.const TAG local.get 0 call $ask)
// TAG is deliberately untrusted. Identity comes from the pinned module and its private import closure.
export function sampleBytes(tag) {
    return Buffer.from(`0061736d01000000010c0260027f7f017f60017f017f020b01036361700361736b0000030201010707010372756e00010a0a010800410${tag}200010000b`, 'hex');
}
function compile(pkg, bytes) {
    const module = new WebAssembly.Module(bytes);
    const imports = WebAssembly.Module.imports(module);
    check(isDeepStrictEqual(imports, [{ module: 'cap', name: 'ask', kind: 'function' }]), 'IMPORTS');
    check(createHash('sha256').update(bytes).digest('hex') === pkg.hash, 'PACKAGE');
    return module;
}

/** Only a dedicated, authenticated host may call command(). Never publish the registry to extensions. */
export function createPermissionHost({ resources, scheduler = createRuntimeScheduler(), now = Date.now,
    available = () => typeof WebAssembly !== 'undefined', load = sampleBytes }) {
    const accounts = new Map();
    const grants = new Map();
    const proposals = new Map();
    function stop(slot, state) {
        const grant = slot.active;
        slot.state = state;
        slot.active = null;
        proposals.delete(slot.proposal);
        if (!grant) return;
        grants.delete(grant.ticket);
        grant.registry.disable(grant.pkg.owner);
        grant.registry.close();
    }
    function isolationReady() {
        try {
            if (available() === true) return true;
        } catch {
            // Probe failure invalidates all dependent instances and outstanding approvals.
        }
        for (const ledger of accounts.values()) {
            for (const slot of ledger.slots.values()) stop(slot, 'disabled');
        }
        return false;
    }
    function snapshot(account, pkg) {
        // The trusted adapter resolves opaque identifiers and revisions from current server state.
        const { revision, chat, book, profile, origin } = resources.scope(account);
        check([revision, chat, book, profile, origin].every(x => typeof x === 'string' && x), 'SCOPE');
        const objects = {
            'chat.read': chat, 'book.read': book, 'private.write': pkg.owner + '/result',
            'model.use': profile, 'budget.spend': 'account-credits', 'network.send': origin,
            'background.run': 'save-result',
        };
        return { revision, objects };
    }
    function guard(grant, job, targets) {
        const { slot, pkg, account, expires, scope, rights } = grant;
        check(slot.active === grant, 'REVOKED');
        check(isolationReady(), 'ISOLATION');
        if (now() >= expires) {
            stop(slot, 'expired');
            throw new Denial('EXPIRED');
        }
        const live = snapshot(account, pkg);
        // Retire the whole approval, including any open review, even if an
        // adapter changed the binding without advancing its revision.
        if (!isDeepStrictEqual(live, scope)) {
            stop(slot, 'stale');
            throw new Denial('STALE');
        }
        const required = jobs.get(job);
        check(required && exact(targets, required), 'OPERATION');
        for (const right of required) {
            check(rights.includes(right), 'DENIED');
            check(targets[right] === scope.objects[right], 'OBJECT');
        }
    }

    // This fixture has one fixed model job per account. Changing the ticket
    // cannot resolve a lost response or release the reservation.
    function unconfirmed(ledger) {
        return ledger.receipts.some(r => r.charged && r.state === 'unknown');
    }
    async function perform(grant, job, targets, signal) {
        const { account, ledger, pkg } = grant;
        const verify = () => guard(grant, job, targets);
        verify();
        const receipt = { id: randomUUID(), component: pkg.owner, job, state: 'pending', charged: 0 };
        // Never evict a pending, paid, discarded or uncertain result to make room.
        if (ledger.receipts.length >= receiptLimit) {
            const oldest = ledger.receipts.findIndex(r => !r.charged && ['done', 'rejected'].includes(r.state));
            check(oldest >= 0, 'CAPACITY');
            ledger.receipts.splice(oldest, 1);
        }
        ledger.receipts.push(receipt);
        try {
            const write = value => {
                verify(); // No await between the final check and synchronous commit.
                resources.write(account, pkg.owner, value);
            };
            let value;
            if (job === 'chat' || job === 'book') {
                value = resources.read(account, job);
            } else if (job === 'save') {
                write('saved');
            } else if (job === 'later') {
                await scheduler.run(account, { kind: 'write', lane: 'disk', target: targets['private.write'], signal }, () => write('background'));
            } else {
                if (job === 'model') {
                    check(!unconfirmed(ledger), 'UNCONFIRMED');
                    check(ledger.spent < limit, 'BUDGET');
                    ledger.spent++;
                    receipt.charged = 1; // Fixed synthetic price. Never refund on uncertain delivery.
                }
                receipt.state = 'sent';
                const reply = await resources.send(account, job, targets);
                receipt.state = 'received';
                verify();
                if (job === 'model') write(reply);
            }
            receipt.state = 'done';
            return { id: receipt.id, value };
        } catch (error) {
            receipt.state = receipt.state === 'sent' ? 'unknown' : receipt.state === 'received' ? 'discarded' : 'rejected';
            throw error;
        }
    }

    function install(offer, rights) {
        const { pkg, slot } = offer;
        check(isolationReady(), 'ISOLATION');
        let module;
        try {
            module = compile(pkg, Buffer.from(load(pkg.tag)));
        } catch (error) {
            stop(slot, 'disabled');
            throw error instanceof Denial ? error : new Denial('ISOLATION');
        }
        stop(slot, 'active');
        const registry = createExtensionServices(owner => owner === pkg.owner);
        const ticket = randomUUID();
        const grant = { ...offer, rights: [...rights], expires: now() + lifetime, registry, ticket, registration: randomUUID() };
        registry.api.register(pkg.owner, { id: 'component', version: 1 }, ({ signal }) => (job, targets) => {
            // A fresh instance has no ambient JS, WASI, session, or reference to another grant.
            const opcode = [...jobs.keys()].indexOf(job);
            check(opcode >= 0, 'OPERATION');
            check(isolationReady(), 'ISOLATION');
            let result;
            const ask = (_tag, op) => {
                check(op === opcode && !result, 'OPERATION');
                result = perform(grant, job, targets, signal);
                return 1;
            };
            let guest;
            try {
                guest = new WebAssembly.Instance(module, { cap: { ask } });
            } catch {
                stop(slot, 'disabled');
                throw new Denial('ISOLATION');
            }
            guest.exports.run(opcode);
            return result;
        });
        slot.active = grant;
        grants.set(ticket, grant);
        return { ticket, registration: grant.registration, expires: grant.expires, version: pkg.version };
    }

    async function command(req) {
        // setUserDataMiddleware + requireLoginMiddleware and signed cookie-session precede this endpoint.
        const account = req.user?.profile?.handle;
        const session = req.session?.permissionSession;
        check(account && req.session?.handle === account && session, 'AUTH');
        const body = req.body;
        const ledger = accounts.get(account) ?? { slots: new Map(), spent: 0, receipts: [] };
        accounts.set(account, ledger);
        const owns = entry => entry && entry.account === account && entry.session === session;
        if (body?.action === 'offer') {
            check(exact(body, ['action', 'release']), 'FIELDS');
            const pkg = catalog.get(body.release);
            check(pkg, 'PACKAGE');
            const slot = ledger.slots.get(pkg.owner) ?? { state: 'new' };
            ledger.slots.set(pkg.owner, slot);
            check(isolationReady(), 'ISOLATION');
            if (slot.active && now() >= slot.active.expires) stop(slot, 'expired');
            const scope = snapshot(account, pkg);
            if (slot.active && !isDeepStrictEqual(slot.active.scope, scope)) stop(slot, 'stale');
            const current = slot.active;
            const previous = current?.rights ?? [];
            proposals.delete(slot.proposal);
            slot.proposal = randomUUID();
            const reviewId = randomUUID();
            proposals.set(slot.proposal, { account, session, slot, pkg, ledger, scope, reviewId, until: now() + lifetime });
            return { proposal: slot.proposal, reviewId, owner: pkg.owner, version: pkg.version, previous: current?.pkg.version,
                limit, spent: ledger.spent, seconds: lifetime / 1000,
                permissions: pkg.rights.map(right => ({ right, object: scope.objects[right],
                    added: !previous.includes(right) || scope.objects[right] !== current.scope.objects[right] })),
                removed: previous.filter(right => !pkg.rights.includes(right)) };
        }
        if (body?.action === 'allow' || body?.action === 'deny') {
            check(exact(body, body.action === 'deny' ? ['action', 'proposal'] : ['action', 'proposal', 'rights']), 'FIELDS');
            const offer = proposals.get(body.proposal);
            check(owns(offer) && now() < offer.until, 'PROPOSAL');
            proposals.delete(body.proposal);
            if (body.action === 'deny') return { state: 'denied' };
            check(Array.isArray(body.rights) && body.rights.length && body.rights.length <= offer.pkg.rights.length
                && new Set(body.rights).size === body.rights.length && body.rights.every(r => offer.pkg.rights.includes(r)), 'DENIED');
            if (!isDeepStrictEqual(snapshot(account, offer.pkg), offer.scope)) {
                stop(offer.slot, 'stale');
                throw new Denial('STALE');
            }
            return install(offer, body.rights);
        }
        if (body?.action === 'status') {
            check(exact(body, ['action']), 'FIELDS');
            isolationReady();
            const components = [];
            for (const [owner, slot] of ledger.slots) {
                if (slot.active && now() >= slot.active.expires) stop(slot, 'expired');
                const pending = proposals.get(slot.proposal);
                if (pending && now() >= pending.until) proposals.delete(slot.proposal);
                if (slot.active && !isDeepStrictEqual(snapshot(account, slot.active.pkg), slot.active.scope)) stop(slot, 'stale');
                if (pending && !isDeepStrictEqual(snapshot(account, pending.pkg), pending.scope)) proposals.delete(slot.proposal);
                const grant = slot.active;
                // Never expose either capability token or any object names here.
                components.push({ owner, state: slot.state, version: grant?.pkg.version,
                    reviewId: owns(proposals.get(slot.proposal)) ? pending.reviewId : undefined,
                    registration: owns(grant) ? grant.registration : undefined });
            }
            return { components, limit, spent: ledger.spent, unconfirmed: unconfirmed(ledger), receipts: structuredClone(ledger.receipts) };
        }
        if (body?.action === 'disable' || body?.action === 'revoke') {
            check(exact(body, ['action', 'component']), 'FIELDS');
            const slot = ledger.slots.get(body.component);
            check(slot, 'COMPONENT');
            stop(slot, body.action === 'disable' ? 'disabled' : 'revoked');
            return { state: slot.state };
        }
        check(body?.action === 'run' && exact(body, ['action', 'ticket', 'job', 'targets']), 'FIELDS');
        const grant = grants.get(body.ticket);
        check(owns(grant), 'TICKET');
        const handler = await grant.registry.api.resolve('component', 1);
        return handler.call(body.job, body.targets);
    }
    return async (req, res) => {
        res.set('Cache-Control', 'no-store');
        try {
            res.json(await command(req));
        } catch (error) {
            if (error instanceof Denial) return res.status(403).json({ error: error.message });
            if (['CLOSED', 'DISABLED', 'REVOKED'].includes(error.code)) return res.status(403).json({ error: 'REVOKED' });
            return res.status(503).json({ error: 'UNAVAILABLE' });
        }
    };
}
