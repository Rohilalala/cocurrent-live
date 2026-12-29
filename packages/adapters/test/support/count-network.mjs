// Preloaded into every process of a test: a resolver that answers every name with this computer,
// and a record of each name looked up and each connection opened.
import dns from "node:dns";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import net from "node:net";

const note = (line) => fs.appendFileSync(process.env.CC_NETWORK_LOG, `${line}\n`);
const answer = { address: "127.0.0.1", family: 4 };
dns.lookup = (host, options, callback) => {
  note(`dns ${host}`);
  const done = typeof options === "function" ? options : callback;
  if (options?.all) done(null, [answer]);
  else done(null, answer.address, answer.family);
};
dns.promises.lookup = async (host, options) => {
  note(`dns ${host}`);
  return options?.all ? [answer] : answer;
};
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  note("connect");
  return connect.apply(this, args);
};
syncBuiltinESMExports();
