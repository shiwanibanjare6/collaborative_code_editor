const ACTIONS = {
    // room membership
    JOIN: 'join',
    JOINED: 'joined',
    DISCONNECTED: 'disconnected',
    LEAVE: 'leave',

    // document sync (versioned, server is the source of truth)
    ROOM_STATE: 'room-state', // server -> client: full document + version (on join / resync)
    SYNC_REQUEST: 'sync-request', // client -> server: "send me the full state again"
    CODE_CHANGE: 'code-change', // client -> server: an edit; server -> others: an accepted edit
    CODE_ACK: 'code-ack', // server -> author: your edit was accepted as version N
    CODE_REJECT: 'code-reject', // server -> author: your edit was based on an old version
};

module.exports = ACTIONS;
