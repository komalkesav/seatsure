import { io, type Socket } from 'socket.io-client';

// One Socket.io connection per logged-in page (MICRO_DESIGN section 9). It
// goes to the page's own origin: Vite passes /socket.io on to the API in
// development, and Nginx will in production. The JWT goes in the handshake.
let socket: Socket | null = null;
let socketToken: string | null = null;

export function liveSocket(token: string): Socket {
  if (socket && socketToken === token) return socket;
  socket?.disconnect();
  // WebSocket only: one connection, no long-polling requests. Where a network
  // blocks WebSockets there are no live updates, but the map still loads.
  socket = io({ auth: { token }, transports: ['websocket'] });
  socketToken = token;
  return socket;
}

export function closeLive(): void {
  socket?.disconnect();
  socket = null;
  socketToken = null;
}
