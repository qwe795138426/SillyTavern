// Only the disposable ST child can reach the synthetic Kobold listener.
const net = require('node:net');
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
    const target = Array.isArray(args[0]) ? args[0][0] : args[0];
    const port = Number(process.env.SYNTHETIC_KOBOLD_PORT);
    if (target?.host === '127.0.0.1' && port > 0 && port !== 8000 && Number(target.port) === port) {
        return connect.apply(this, args);
    }
    console.error('OUTBOUND DENIED');
    throw Error('offline');
};
