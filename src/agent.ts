import http from "node:http";
import https from "node:https";
import type { Socket } from "node:net";

const activeTimeoutMs = 30_000;
const agentOptions: http.AgentOptions = {
  keepAlive: true,
  keepAliveMsecs: 1000, // TCP keep-alive probe interval
  maxSockets: 100, // Max concurrent connections per host
  maxFreeSockets: 10, // Max idle connections to keep
  timeout: activeTimeoutMs,
  scheduling: "fifo", // Use first-in-first-out for better connection reuse
};

export function createAgents(idleTimeoutMs = 4000): { httpAgent: http.Agent; httpsAgent: https.Agent } {
  function withIdleTimeout<T extends new (...args: any[]) => http.Agent>(Base: T) {
    return class extends Base {
      override keepSocketAlive(socket: Socket) {
        // Node may reject reuse or choose a shorter timeout from the server's Keep-Alive header.
        const keep = Boolean(super.keepSocketAlive(socket));
        if (keep && (!socket.timeout || socket.timeout > idleTimeoutMs)) {
          socket.setTimeout(idleTimeoutMs);
        }
        return keep;
      }

      override reuseSocket(socket: Socket, request: http.ClientRequest) {
        super.reuseSocket(socket, request);
        socket.setTimeout(activeTimeoutMs);
      }
    };
  }

  const HttpAgent = withIdleTimeout(http.Agent);
  const HttpsAgent = withIdleTimeout(https.Agent);
  return { httpAgent: new HttpAgent(agentOptions), httpsAgent: new HttpsAgent(agentOptions) };
}

export const { httpAgent, httpsAgent } = createAgents();

/**
 * Returns the appropriate agent based on URL protocol
 */
export function getAgent(url: string): http.Agent | https.Agent {
  return url.startsWith("https://") ? httpsAgent : httpAgent;
}
