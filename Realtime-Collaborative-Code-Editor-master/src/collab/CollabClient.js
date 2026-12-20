/*
 * Client side of the collaborative sync protocol.
 *
 * It is plain JavaScript (no React, no CodeMirror) so the same class runs in
 * the browser and in the Node simulation test (scripts/collab-sim.js).
 *
 * Idea in one line: the server keeps the official document and a version
 * number; every edit says "I made this change on top of version N"; the
 * server accepts it only if N is still the latest version, otherwise the
 * client rebases its edit on top of the newer document and sends it again.
 *
 * State kept here:
 *   serverText / serverVersion  last document state the server confirmed
 *   inFlight                    the one edit we sent and are waiting on
 *                               (at most one at a time; anything typed
 *                               meanwhile is batched into the next send)
 */
const ACTIONS = require('../actions/Actions');
const { diff, applyChanges, rebaseChanges } = require('./textOps');

function randomId() {
    return Math.random().toString(36).slice(2, 10);
}

class CollabClient {
    /**
     * @param {object}   opts
     * @param {object}   opts.socket   socket.io client socket
     * @param {string}   opts.roomId
     * @param {function} opts.getText  () => current editor text
     * @param {function} opts.setText  (newText) => apply text to the editor
     *                                 without echoing it back as a local edit
     */
    constructor({ socket, roomId, getText, setText }) {
        this.socket = socket;
        this.roomId = roomId;
        this.getText = getText;
        this.setText = setText;

        // "thread" identifier for this browser tab: every edit is tagged with
        // clientId + a sequence number, e.g. "k3j9x2ab:17"
        this.clientId = randomId();
        this.seq = 0;

        this.serverText = '';
        this.serverVersion = 0;
        this.inFlight = null; // { editId, seq, text }
        this.ready = false; // true after the first ROOM_STATE
        this.syncing = false; // waiting for a full resync

        this.handlers = {
            [ACTIONS.ROOM_STATE]: (msg) => this.onRoomState(msg),
            [ACTIONS.CODE_CHANGE]: (msg) => this.onRemoteChange(msg),
            [ACTIONS.CODE_ACK]: (msg) => this.onAck(msg),
            [ACTIONS.CODE_REJECT]: (msg) => this.onReject(msg),
        };
        Object.entries(this.handlers).forEach(([event, fn]) => socket.on(event, fn));
    }

    detach() {
        Object.entries(this.handlers).forEach(([event, fn]) => this.socket.off(event, fn));
    }

    // payload for ACTIONS.JOIN, so the server can tell us which of our edits it already has
    joinPayload(username) {
        return { roomId: this.roomId, username, clientId: this.clientId };
    }

    // called on every (re)connect, before JOIN is emitted
    onReconnect() {
        this.syncing = true;
    }

    // call this whenever the user edits the document
    onLocalChange() {
        this.flush();
    }

    // send local edits to the server (only one edit in flight at a time)
    flush() {
        if (!this.ready || this.syncing || this.inFlight) return;
        const text = this.getText();
        if (text === this.serverText) return; // nothing new to send

        this.seq += 1;
        const editId = `${this.clientId}:${this.seq}`;
        this.inFlight = { editId, seq: this.seq, text };
        this.socket.emit(ACTIONS.CODE_CHANGE, {
            roomId: this.roomId,
            editId,
            baseVersion: this.serverVersion,
            changes: diff(this.serverText, text), // only the changed parts are sent
        });
    }

    // server accepted our edit -> it is now part of the official document
    onAck({ editId, version }) {
        if (!this.inFlight || editId !== this.inFlight.editId) return;
        this.serverText = this.inFlight.text;
        this.serverVersion = version;
        this.inFlight = null;
        this.flush(); // send whatever was typed while we were waiting
    }

    // server rejected our edit because someone else's edit got in first.
    // Their edit has already reached us (socket.io keeps order) and our
    // text was rebased on top of it, so we simply send again.
    onReject({ editId, version }) {
        if (!this.inFlight || editId !== this.inFlight.editId) return;
        this.inFlight = null;
        if (version !== this.serverVersion) {
            this.requestResync(); // we missed something, get the full state
        } else {
            this.flush();
        }
    }

    // another user's edit was accepted by the server
    onRemoteChange({ changes, version }) {
        if (!this.ready || this.syncing) return;
        if (version !== this.serverVersion + 1) {
            this.requestResync(); // gap in versions -> never guess, resync
            return;
        }
        const newServerText = applyChanges(this.serverText, changes);
        this.integrate(newServerText, changes);
        this.serverVersion = version;
    }

    // full document from the server (on join, reconnect or resync)
    onRoomState({ code, version, lastSeq }) {
        // Idempotency: if the server already applied the edit we were waiting
        // on (e.g. the ack got lost in a reconnect), don't apply it twice.
        if (this.inFlight && lastSeq >= this.inFlight.seq) {
            this.serverText = this.inFlight.text;
        }
        this.inFlight = null;

        this.integrate(code, diff(this.serverText, code));
        this.serverVersion = version;
        this.ready = true;
        this.syncing = false;
        this.flush();
    }

    // Bring the editor up to date with the server while keeping any local
    // edits that the server has not seen yet (conflict handling).
    integrate(newServerText, theirChanges) {
        const local = this.getText();
        if (local === this.serverText) {
            // no pending local edits: just take the server's document
            this.setText(newServerText);
        } else {
            // pending local edits: rebase them on top of the other user's edit
            const mine = diff(this.serverText, local);
            const rebased = applyChanges(newServerText, rebaseChanges(mine, theirChanges));
            this.setText(rebased);
        }
        this.serverText = newServerText;
    }

    requestResync() {
        if (this.syncing) return;
        this.syncing = true;
        this.socket.emit(ACTIONS.SYNC_REQUEST, { roomId: this.roomId, clientId: this.clientId });
    }
}

module.exports = CollabClient;
