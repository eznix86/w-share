import { headerValues, RawConnection, requestText } from "../../raw-http.ts";
import { FakeTunnel } from "../../tunnel.ts";
import type { Check } from "./check.ts";

const UPLOADS = 20;
const BODY = Buffer.alloc(30 * 1024 * 1024, "a");

export const refusedUploadCheck: Check = {
  name: "a refused 30 MB upload gets its whole 413",
  async run(server) {
    const { host } = await FakeTunnel.register(server);
    const failures: string[] = [];

    for (let upload = 0; upload < UPLOADS; upload += 1) {
      const connection = await RawConnection.open(server.port);

      try {
        connection.write(requestText({ method: "POST", path: "/upload", host, headers: [`Content-Length: ${BODY.length}`] }));
        connection.write(BODY);
        const response = await connection.readResponse();

        if (response.status !== 413 || headerValues(response, "content-length").length === 0) {
          failures.push(response.statusLine);
        }
      } catch (error) {
        failures.push(String(error).slice(0, 120));
      } finally {
        connection.destroy();
      }
    }

    return {
      passed: failures.length === 0,
      measured: `${UPLOADS - failures.length}/${UPLOADS} complete${failures[0] ? `, first failure: ${failures[0]}` : ""}`,
      limit: `${UPLOADS}/${UPLOADS}`,
    };
  },
};
