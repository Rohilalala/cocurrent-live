/**
 * Side-effect module for every Node process that calls `fetch`: import it before the first request.
 *
 * Node 24.20's undici calls `socket.setTypeOfService(0)` just before writing a request. On macOS a
 * socket the peer has already reset answers EINVAL, and net.js throws it from a socket event handler,
 * outside the promise `fetch` returned, so the process exits. The type of service is only a hint:
 * with that one error ignored the write fails on the dead socket and `fetch` rejects like any other
 * lost connection. Catching it at process level instead would leave undici's client stopped half-way
 * through its send loop. Everything else is thrown as before.
 */
import { Socket } from "node:net";

type SetTypeOfService = (this: Socket, tos: number) => Socket;
const proto = Socket.prototype as unknown as { setTypeOfService?: SetTypeOfService };
const set = proto.setTypeOfService;

// Only where Node has the method: a library that looks for it must not find ours on a Node without it.
if (set !== undefined) {
  proto.setTypeOfService = function (tos) {
    try {
      return set.call(this, tos);
    } catch (error) {
      const { code, syscall } = error as NodeJS.ErrnoException;
      if (code !== "EINVAL" || syscall !== "setTypeOfService") throw error;
      return this;
    }
  };
}
