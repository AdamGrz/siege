# Siege, online version

- `server.js`: the game server (Node 18 or newer, no packages needed)
- `public/index.html`: the whole game. The server runs the rules from this same file.

**Try it at home:** run `node server.js` in this folder, then open http://localhost:3000 in two browser windows.

**Render:** New > Web Service, pick the repository. Runtime: Node. Build command: `npm install`. Start command: `npm start`. Instance type: Free.

**Updating:** replace `public/index.html` (and `server.js` if it has changed) and push. A restart ends any games in progress.

**Voice chat** works by itself on an https address (Render has one) and on localhost. If some pairs of players never get connected, their networks need a relay (TURN) server: rent one and set `TURN_URL`, `TURN_USER` and `TURN_PASS` under Environment on Render.
