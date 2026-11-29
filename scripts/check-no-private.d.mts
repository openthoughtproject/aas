type Io = { stdout: { write(chunk: string): unknown }; stderr: { write(chunk: string): unknown } };
export function privateMarkers(privateRoot: string): string[];
export function scanRepository(root: string, markers: readonly string[], privateRoot?: string): string[];
export function main(root: string, env: Record<string, string | undefined>, io: Io): number;
