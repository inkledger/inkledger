// Why a git command failed, in words of ours (docs/work/reference-code.md). git repeats what it was told: a
// host's answer, a file's name, a branch's. A host may write there what it was sent, however it likes to, so
// none of it is kept: a log has one of these causes, and how the command ended.

/** Lines that are the host's own. Out before anything is read from the rest. */
const HOST_SAID = /^\s*(remote:|(fatal|error): remote error:)/;
export const withoutHost = (said: string): string => said.split(/[\r\n]+/).filter((l) => !HOST_SAID.test(l)).join("\n");

const CAUSES: readonly (readonly [RegExp, string])[] = [
  [/certificate has expired/i, "its certificate has expired"],
  [/no alternative certificate subject name|certificate subject name/i, "its certificate is for another name"],
  [/unable to get local issuer|self[- ]signed certificate|unable to verify the first certificate|CAfile: none/i, "its certificate is from an authority not trusted here"],
  [/SSL certificate|certificate verif|SSL peer certificate|setting certificate/i, "its certificate can't be trusted"],
  [/Authentication failed for|could not read (Username|Password)/i, "it refused what it was asked with"],
  [/Could not resolve/i, "its name leads nowhere"],
  [/Connection refused|Failed to connect|Couldn't connect|No route to host|Network is unreachable/i, "nothing answers there"],
  [/Operation too slow|timed out/i, "it took too long to answer"],
  [/SSL_connect|SSL_ERROR|SSL routines/i, "no secure connection could be made"],
  [/couldn't find remote ref|Remote branch .* not found|not our ref/i, "no such branch there"],
  [/repository '.*' not found/i, "no such repository there, or not for who asks"],
  [/No space left/i, "the disk is full"],
  [/File name too long/i, "a file's name is too long for this disk"],
  [/\.lock': File exists/i, "another git left its lock"],
  [/not a git repository/i, "what is here isn't a repository"],
  [/corrupt|bad object|bad tree|inflate|missing (blob|tree|commit)|unable to read|invalid index-pack/i, "something here is damaged or missing"],
  [/Permission denied|Operation not permitted/i, "not allowed on this disk"],
  [/hung up unexpectedly|early EOF|unexpected disconnect|Connection reset|Broken pipe|Empty reply/i, "it was cut off on the way"],
  [/protocol error|invalid server response|unknown object format/i, "it doesn't answer as a git host does"],
];
const UNKNOWN = "no cause known here";

/** `ended`: how it ended, as we say it (an exit code, a signal). */
export function causeOf(said: string, ended: string): string {
  const own = withoutHost(said);
  const status = /The requested URL returned error: ([1-5]\d\d)\b/.exec(own)?.[1];
  return `${status ? `it answered ${status}` : (CAUSES.find(([says]) => says.test(own))?.[1] ?? UNKNOWN)} (${ended})`;
}

/** Whether all of a failure's words are ours (tests). */
export const ofOurs = (cause: string): boolean => {
  const said = /^(.*) \((exit \d+|SIG[A-Z]+|E[A-Z]+|stopped after \d+ s|more than it may say|not started)\)$/.exec(cause)?.[1];
  return said !== undefined && (said === UNKNOWN || /^it answered \d{3}$/.test(said) || CAUSES.some(([, ours]) => ours === said));
};

/** An error in a log: what the system says of a file goes without its name, which may be a repository's. */
export function words(e: unknown): string {
  if (!(e instanceof Error)) return "stopped";
  return "syscall" in e && "code" in e ? `${String(e.code)} (${String(e.syscall)})` : e.message;
}
