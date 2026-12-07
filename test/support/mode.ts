/**
 * Where tests say the Standard-mode record is: a place that never exists, so a Sentinel a test starts runs in Basic
 * mode even on a machine where AAS is installed in Standard mode. Without it the tests would read that machine's real
 * record and, rightly, be refused (core/standard.ts: the record's place never comes from the environment).
 */
export const NO_MODE_FILE = '/nonexistent/aas-test/mode';
