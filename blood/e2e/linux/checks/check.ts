import type { NativeServer } from "./native.ts";

export type Outcome = { passed: boolean; measured: string; limit: string };

export type Check = { name: string; run: (server: NativeServer) => Promise<Outcome> };
