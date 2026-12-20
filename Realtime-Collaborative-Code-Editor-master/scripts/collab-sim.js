/*
 * Concurrency test for the sync protocol.
 *
 * Starts the real server, connects several clients (the same CollabClient
 * class the browser uses, with a plain string standing in for CodeMirror),
 * makes them type, delete and replace text at random positions at the same
 * time, and checks that:
 *   1. every client ends with exactly the same document as the server
 *   2. no client's typed text was lost
 *   3. two different rooms never see each other's edits
 *
 * Run:  npm run test:collab
 */
const { spawn } = require('child_process');
const path = require('path');
const { io } = require('socket.io-client');
const ACTIONS = require('../src/actions/Actions');
const CollabClient = require('../src/collab/CollabClient');
const { rebaseChanges, applyChanges } = require('../src/collab/textOps');

const PORT = 5055;
const URL = `http://localhost:${PORT}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failures = 0;
const check = (ok, msg) => {
    console.log(`${ok ? 'PASS' : 'FAIL'}  ${msg}`);
    if (!ok) failures++;
};

// ---- unit checks for the rebase rules -------------------------------------
function unitTests() {
    const base = 'hello world';
    const rebaseText = (mine, theirs) =>
        applyChanges(applyChanges(base, [theirs]), rebaseChanges([mine], [theirs]));

    // edits in different places: both kept
    check(
        rebaseText({ from: 11, to: 11, text: '!' }, { from: 0, to: 0, text: '>> ' }) === '>> hello world!',
        'non-overlapping edits are both kept'
    );
    // both insert at the same spot: server-first edit stays first
    check(
        rebaseText({ from: 5, to: 5, text: 'B' }, { from: 5, to: 5, text: 'A' }) === 'helloAB world',
        'same-position inserts are ordered, nothing lost'
    );
    // I delete a word the other user is editing inside: my delete must not eat their insert
    check(
        rebaseText({ from: 6, to: 11, text: '' }, { from: 8, to: 8, text: 'XX' }) === 'hello XX',
        'overlapping delete never deletes the other user\'s new text'
    );
    // I edited in two places; their insert lands between my two edits: all three survive in place
    {
        const mine = [{ from: 0, to: 0, text: '[' }, { from: 11, to: 11, text: ']' }];
        const theirs = [{ from: 6, to: 6, text: 'big ' }];
        const result = applyChanges(applyChanges(base, theirs), rebaseChanges(mine, theirs));
        check(result === '[hello big world]', 'their edit between two of my edits stays in place');
    }
    // both delete the same word: deleted once
    check(
        rebaseText({ from: 6, to: 11, text: '' }, { from: 6, to: 11, text: '' }) === 'hello ',
        'double delete of the same range is applied once'
    );
}

// ---- multi-client simulation ---------------------------------------------
function makeClient(roomId, name) {
    const socket = io(URL, { transports: ['websocket'], forceNew: true });
    const state = { text: '', socket, name, typed: [] };
    state.collab = new CollabClient({
        socket,
        roomId,
        getText: () => state.text,
        setText: (t) => {
            state.text = t;
        },
    });
    socket.on('connect', () => {
        state.collab.onReconnect();
        socket.emit(ACTIONS.JOIN, state.collab.joinPayload(name));
    });
    return state;
}

function randomEdit(c, step) {
    const len = c.text.length;
    const r = Math.random();
    if (r < 0.65 || len < 5) {
        // insert a unique token (plus a filler space) between two existing tokens
        const token = `<${c.name}${step}>`;
        const boundaries = [0];
        for (let i = 0; i < len; i++) if (c.text[i] === '>' && c.text[i + 1] !== '>') boundaries.push(i + 1);
        const pos = boundaries[Math.floor(Math.random() * boundaries.length)];
        c.text = c.text.slice(0, pos) + token + ' ' + c.text.slice(pos);
        c.typed.push(token);
    } else {
        // delete a filler space (tokens are never deleted, so we can check them later)
        const spaces = [];
        for (let i = 0; i < len; i++) if (c.text[i] === ' ') spaces.push(i);
        if (!spaces.length) return;
        const pos = spaces[Math.floor(Math.random() * spaces.length)];
        c.text = c.text.slice(0, pos) + c.text.slice(pos + 1);
    }
    c.collab.onLocalChange();
}

async function waitForServerState(roomId) {
    const probe = io(URL, { transports: ['websocket'], forceNew: true });
    const state = await new Promise((resolve) => {
        probe.on('connect', () => probe.emit(ACTIONS.JOIN, { roomId, username: 'probe', clientId: 'probe' }));
        probe.on(ACTIONS.ROOM_STATE, resolve);
    });
    probe.disconnect();
    return state;
}

async function main() {
    unitTests();

    const server = spawn(process.execPath, [path.join(__dirname, '..', 'server.js')], {
        env: { ...process.env, PORT: String(PORT) },
        stdio: 'ignore',
    });
    await sleep(800);

    try {
        const roomA = ['alice', 'bob', 'carol', 'dave'].map((n) => makeClient('room-A', n));
        const roomB = ['eve', 'frank'].map((n) => makeClient('room-B', n));
        const all = [...roomA, ...roomB];
        await sleep(500);

        // everyone types at the same time, 60 edits each, 0-15 ms apart
        await Promise.all(
            all.map(async (c) => {
                for (let i = 0; i < 60; i++) {
                    randomEdit(c, i);
                    await sleep(Math.random() * 15);
                }
            })
        );

        // drop and restore one connection mid-session (reconnect + resync)
        roomA[1].socket.io.engine.close();
        randomEdit(roomA[1], 'offline');
        await sleep(2500);

        for (const [roomId, clients] of [['room-A', roomA], ['room-B', roomB]]) {
            const server = await waitForServerState(roomId);
            const same = clients.every((c) => c.text === server.code);
            check(same, `${roomId}: all ${clients.length} clients converged to the server document (version ${server.version})`);
            const lost = clients.flatMap((c) => c.typed.filter((t) => !server.code.includes(t)));
            check(lost.length === 0, `${roomId}: no typed text lost${lost.length ? ' (missing ' + lost.join(',') + ')' : ''}`);
        }

        const aCode = roomA[0].text;
        const bCode = roomB[0].text;
        check(!/<eve|<frank/.test(aCode) && !/<alice|<bob|<carol|<dave/.test(bCode), 'rooms are isolated');

        all.forEach((c) => c.socket.disconnect());
    } finally {
        server.kill();
    }

    console.log(failures ? `\n${failures} check(s) failed` : '\nAll checks passed');
    process.exit(failures ? 1 : 0);
}

main();
