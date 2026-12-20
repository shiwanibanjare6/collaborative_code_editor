const express = require('express');
const app = express();

const http = require('http');
const {Server} = require('socket.io');

const ACTIONS = require('./src/actions/Actions');
const {applyChanges, isValidChanges} = require('./src/collab/textOps');

const server = http.createServer(app);
const io = new Server(server);

const MAX_DOC_SIZE = 1024 * 1024; // 1 MB per room document
const EMPTY_ROOM_TTL_MS = 10 * 60 * 1000; // keep an empty room's code for 10 minutes

const userSocketMap = {}; // socketId -> username
const socketClientMap = {}; // socketId -> clientId (the browser tab's edit "thread" id)

/*
 * Authoritative state of every room (in memory).
 *   code     the official document
 *   version  increases by 1 for every accepted edit
 *   lastSeq  clientId -> last edit sequence number applied (idempotency)
 */
const roomState = new Map();

function getRoom(roomId) {
    if (!roomState.has(roomId)) {
        roomState.set(roomId, {code: '', version: 0, lastSeq: new Map()});
    }
    return roomState.get(roomId);
}

function getAllConnectedClients(roomId) {
    // Map
    return Array.from(io.sockets.adapter.rooms.get(roomId) || []).map(
        (socketId) => {
            return {
                socketId,
                username: userSocketMap[socketId],
            };
        }
    );
}

function sendRoomState(socket, roomId) {
    const room = getRoom(roomId);
    const clientId = socketClientMap[socket.id];
    socket.emit(ACTIONS.ROOM_STATE, {
        code: room.code,
        version: room.version,
        lastSeq: room.lastSeq.get(clientId) || 0,
    });
}

io.on('connection', (socket) => {
    console.log('socket connected', socket.id);

    socket.on(ACTIONS.JOIN, ({roomId, username, clientId} = {}) => {
        if (typeof roomId !== 'string' || !roomId) return;
        userSocketMap[socket.id] = username;
        socketClientMap[socket.id] = clientId;
        socket.join(roomId);

        // the new user gets the current document straight from the server
        sendRoomState(socket, roomId);

        const clients = getAllConnectedClients(roomId);
        clients.forEach(({socketId}) => {
            io.to(socketId).emit(ACTIONS.JOINED, {
                clients,
                username,
                socketId: socket.id,
            });
        });
    });

    socket.on(ACTIONS.SYNC_REQUEST, ({roomId} = {}) => {
        if (!socket.rooms.has(roomId)) return;
        sendRoomState(socket, roomId);
    });

    /*
     * Conflict handling (optimistic concurrency control):
     * an edit is accepted only if it was made on the latest version.
     * Node handles one event at a time, so edits in a room are applied
     * strictly one after another and every client sees the same order.
     */
    socket.on(ACTIONS.CODE_CHANGE, ({roomId, editId, baseVersion, changes} = {}) => {
        // room isolation: you can only edit rooms you have joined
        if (!socket.rooms.has(roomId)) return;
        const room = getRoom(roomId);

        if (baseVersion !== room.version) {
            // someone else's edit got in first -> client must rebase and retry
            socket.emit(ACTIONS.CODE_REJECT, {editId, version: room.version});
            return;
        }

        const newCode = isValidChanges(changes, room.code)
            ? applyChanges(room.code, changes)
            : null;
        if (newCode === null || newCode.length > MAX_DOC_SIZE) {
            sendRoomState(socket, roomId); // bad edit: put the client back in sync
            return;
        }

        room.code = newCode;
        room.version += 1;
        const [clientId, seq] = String(editId).split(':');
        room.lastSeq.set(clientId, Number(seq) || 0);

        socket.emit(ACTIONS.CODE_ACK, {editId, version: room.version});
        socket.to(roomId).emit(ACTIONS.CODE_CHANGE, {
            changes,
            version: room.version,
            editId,
            author: socket.id,
        });
    });

    socket.on('disconnecting', () => {
        const rooms = [...socket.rooms];
        rooms.forEach((roomId) => {
            socket.in(roomId).emit(ACTIONS.DISCONNECTED, {
                socketId: socket.id,
                username: userSocketMap[socket.id],
            });
            // last person left -> free the room's memory after a grace period
            // (so a quick refresh or network blip doesn't wipe the document)
            const members = io.sockets.adapter.rooms.get(roomId);
            if (members && members.size <= 1 && roomState.has(roomId)) {
                setTimeout(() => {
                    if (!io.sockets.adapter.rooms.get(roomId)) roomState.delete(roomId);
                }, EMPTY_ROOM_TTL_MS).unref();
            }
        });
        delete userSocketMap[socket.id];
        delete socketClientMap[socket.id];
    });
});

// Serve response in production
app.get('/', (req, res) => {
    const htmlContent = '<h1>Welcome to the code editor server</h1>';
    res.setHeader('Content-Type', 'text/html');
    res.send(htmlContent);
});

const PORT = process.env.PORT || process.env.SERVER_PORT || 5000;
server.listen(PORT, () => console.log(`Listening on port ${PORT}`));
