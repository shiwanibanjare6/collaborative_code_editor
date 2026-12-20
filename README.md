# Sync Code

**Sync Code** is a real-time collaborative code editor that allows multiple users to edit code together in the same room.

Users can create a room, share the room ID, and work on the same code editor. Changes made by one user are synchronized with other users in the room using Socket.io.

## Features

* Real-time collaborative code editing
* Create and join rooms using a Room ID
* Multiple users can edit code together
* Syntax highlighting
* Different editor themes
* Copy Room ID
* Leave a room
* Conflict handling for concurrent edits (versioned edits + rebasing)
* Late joiners and reconnecting users get the latest document from the server
* Upload a file into the editor (append or replace)

## Tech Stack

* React.js
* Node.js
* Express.js
* Socket.io
* CodeMirror
* React Hot Toast
* Recoil

## How It Works

The frontend is built using React.js and CodeMirror.

Socket.io is used to establish real-time communication between the client and server. When a user changes the code, the change is sent to the server and then shared with other users in the same room.

```text
User 1
   |
   | Code Changes
   ↓
Socket.io Server
   |
   | Sends Changes
   ↓
User 2
```

This allows users in the same room to see code changes in real time.

### Conflict handling (concurrent edits)

The server keeps the official copy of each room's code and a **version number**.

1. Every edit is sent as a small list of changes (`{from, to, text}`) plus the
   version it was made on and an edit id (`clientId:sequenceNumber`).
2. If the version is still the latest, the server applies it, bumps the version,
   sends an **ack** to the author and broadcasts the change to the rest of the room.
3. If another user's edit got in first, the server **rejects** it. The client has
   already received that other edit, so it **rebases** its own unsent changes on
   top of it (shifts positions, never deletes the other user's new text) and sends
   again.
4. Each client has at most one edit in flight; anything typed while waiting is
   batched into the next send.

Because the server applies edits one at a time in a fixed order, every user ends
up with exactly the same document. Remote edits are applied as ranges, so your
cursor stays where it was.

Code: `src/collab/textOps.js` (diff / apply / rebase), `src/collab/CollabClient.js`
(client protocol), `server.js` (room state, versions, ack / reject).

### Testing the sync logic

```bash
npm run test:collab
```

Starts the server, connects 6 simulated users in 2 rooms, makes them edit at
random positions at the same time (plus one dropped connection), and checks that
everyone converges to the same text, no typed text is lost, and rooms stay isolated.

## Running Locally

### Requirements

* Node.js
* npm

### Installation

Clone the repository:

```bash
git clone https://github.com/your-username/your-repository.git
cd your-repository
```

Install dependencies:

```bash
npm install
```

Create a `.env` file and add the required environment variables.

Start the frontend:

```bash
npm start
```

Start the server in another terminal:

```bash
npm run server:dev
```

Open:

```text
http://localhost:3000
```

## How to Use

1. Create a new room.
2. Enter your username.
3. Copy the Room ID.
4. Open the application in another browser window.
5. Join using the same Room ID.
6. Start editing the code together.

## Future Improvements

* Voice and video chat
* Code execution
* User authentication
* Persist room documents in Redis / a database (currently in memory)

