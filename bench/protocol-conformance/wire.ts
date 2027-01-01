import { frameLimit, primeLimit, protocol, tag, type Shape, type Union } from "./prime";
import shapes from "./shapes.json";

export type ObjectValue = Record<string, unknown>;
type Variant = { variant: string; fields: ObjectValue };
type Command = Variant & { id: string; clientId?: string; wrapped: boolean };
type Event = Variant & { error?: Variant };

export function object(value: unknown): value is ObjectValue {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function parse(text: string): unknown {
  return JSON.parse(text, (_key, value, context?: { source?: string }) =>
    typeof value === "number" && !Number.isSafeInteger(value) && context?.source && /^-?\d+$/.test(context.source)
      ? BigInt(context.source) : value);
}

export function stringify(value: unknown) {
  const { rawJSON } = JSON as JSON & { rawJSON(text: string): unknown };
  return JSON.stringify(value, (_, v) => typeof v === "bigint" ? rawJSON(String(v)) : v);
}

const records: Record<string, Shape> = {
  DaemonProtocolInfo: { name: "String", version: "u64" },
  DaemonEventCursor: { generation: "String", sequence: "u64" },
  DaemonResumeCursor: { activeSessionId: "Option<String>", generation: "Option<String>", sequence: "Option<u64>", eventSequence: "Option<u64>" },
  DaemonEventMeta: { id: "String", protocol: "DaemonProtocolInfo", emittedAt: "String", activeSessionId: "Option<String>", sequence: "Option<u64>", cursor: "Option<DaemonEventCursor>", replayed: "Option<bool>" },
  DaemonReplayInfo: { status: "ReplayStatus", fromSequence: "Option<u64>", toSequence: "u64", fromCursor: "Option<DaemonEventCursor>", toCursor: "Option<DaemonEventCursor>", reason: "Option<String>" },
  DaemonSavedSessionInfo: { path: "String", id: "String", cwd: "String", created: "String", modified: "String", messageCount: "u64", firstMessage: "String" },
  DaemonSessionSnapshot: { activeSessionId: "String", summary: "Value", state: "Value", messages: "Vec<AgentMessage>", lastEventSequence: "u64", lastEventCursor: "Option<DaemonEventCursor>" },
  DaemonRuntimeIdentity: { buildId: "String", executablePath: "String" },
  DaemonUpdateResume: { updateId: "Option<String>", complete: "bool" },
  ChildOutcomeSummary: { taskState: "String", repliedSinceTask: "bool" },
  Usage: { input: "u64", output: "u64", cacheRead: "u64", cacheWrite: "u64", totalTokens: "u64", cost: "Cost" },
  Cost: { input: "number", output: "number", cacheRead: "number", cacheWrite: "number", total: "number" },
};

const choices: Record<string, string[]> = {
  ReplayStatus: ["complete", "partial", "unavailable"],
  DaemonClosingReason: ["shutdown", "update"],
  DaemonSessionClosedReason: ["killed", "shutdown", "completed", "replaced", "update"],
  Transport: ["sse", "websocket", "websocket-cached", "auto"],
  StreamingBehavior: ["steer", "followUp"],
  CycleDirection: ["forward", "backward"],
  ForkPosition: ["before", "at"],
  DaemonSessionLifecycle: ["resident", "client_owned"],
  SnapshotPurpose: ["attach", "replacement", "resync"],
  ServiceTier: ["auto", "default", "flex", "scale", "priority"],
};

function valid(type: string, v: unknown): boolean {
  if (type.startsWith("Option<")) return v == null || valid(type.slice(7, -1), v);
  if (type.startsWith("Vec<")) return Array.isArray(v) && v.every(item => valid(type.slice(4, -1), item));
  if (Object.hasOwn(choices, type)) return typeof v === "string" && choices[type].includes(v);
  if (Object.hasOwn(records, type)) return object(v) && fieldsMatch(records[type], v);
  switch (type) {
    case "String": case "DaemonClientId": case "DaemonCommandId":
    case "DaemonClientCapability": case "DaemonServerCapability": return typeof v === "string";
    case "Value": return v !== undefined;
    case "bool": return typeof v === "boolean";
    case "number": return Number.isFinite(v);
    case "u32": return typeof v === "number" && Number.isInteger(v) && v >= 0 && v <= 0xffffffff;
    case "i64": case "u64": case "DaemonEventSequence":
      if (typeof v === "number") return Number.isSafeInteger(v) && (type === "i64" || v >= 0);
      if (typeof v !== "bigint") return false;
      return type === "i64" ? BigInt.asIntN(64, v) === v : BigInt.asUintN(64, v) === v;
    case "BTreeMap<String, String>": return object(v) && Object.values(v).every(s => typeof s === "string");
    case "TranscriptPage": return object(v) && valid("u64", v.limit) &&
      (v.from === "end" ? valid("Option<String>", v.before) :
        v.from === "start" && valid("Option<String>", v.after) && valid("Option<String>", v.until));
    case "AgentMessage": return object(v) && typeof v.role === "string" &&
      ["user", "assistant", "toolResult", "bashExecution", "custom", "branchSummary", "compactionSummary"].includes(v.role);
    case "DaemonErrorInfo": return object(v) && typeof v.code === "string";
    default: throw Error("unhandled wire field " + type);
  }
}

function fieldsMatch(shape: Shape, fields: ObjectValue) {
  return Object.entries(shape).every(([name, type]) =>
    type.startsWith("default:") ? fields[name] === undefined || valid(type.slice(8), fields[name]) : valid(type, fields[name]));
}

function decode(union: Union, value: unknown, key: "type" | "code"): Variant {
  if (!object(value) || typeof value[key] !== "string") throw Error("missing wire tag");
  const { [key]: name, ...fields } = value;
  const variant = Object.keys(union).find(k => tag(k) === name);
  if (!variant && key === "code") return { variant: "Unknown", fields: {} };
  if (!variant) throw Error("unknown wire tag");
  const shape = union[variant];
  if (!fieldsMatch(shape, fields)) throw Error("invalid payload");
  // Command and event rest maps preserve extensions. Error info and response do not.
  if (key === "code" || variant === "Response") {
    for (const k of Object.keys(fields)) if (!Object.hasOwn(shape, k)) delete fields[k];
  }
  for (const [k, type] of Object.entries(shape)) {
    // SetServiceTier serializes None as an explicit reset.
    if (type === "Option<ServiceTier>") fields[k] ??= null;
    else if (type.startsWith("Option<") && fields[k] == null) delete fields[k];
    if (!Object.hasOwn(fields, k) && type.startsWith("default:")) fields[k] = type === "default:String" ? "" : null;
  }
  return { variant, fields };
}

export function readCommand(text: string): Command {
  const frame = parse(text);
  if (!object(frame)) throw Error("invalid frame");
  const wrapped = frame.type === "command";
  if (wrapped) {
    if (typeof frame.id !== "string" || (frame.clientId != null && typeof frame.clientId !== "string"))
      throw Error("invalid envelope");
    if (!object(frame.protocol) || frame.protocol.name !== protocol.name || frame.protocol.version !== protocol.version)
      throw Error("unsupported protocol");
  }
  const value = wrapped ? frame.command : frame;
  let command;
  try {
    command = decode(shapes.inbound, value, "type");
  } catch {
    const name = object(value) && typeof value.type === "string" ? value.type : "unknown";
    throw Error(shapes.known.includes(name) ? "invalid command" : "unknown command");
  }
  return { ...command, wrapped, id: typeof frame.id === "string" ? frame.id : "",
    ...(wrapped && typeof frame.clientId === "string" && { clientId: frame.clientId }) };
}

export function writeCommand({ variant, fields, id, clientId, wrapped }: Command) {
  const command = { type: tag(variant), ...fields };
  return stringify(wrapped ? { type: "command", id, protocol, clientId, command } : command);
}

export function readEvent(text: string): Event {
  const event = decode(shapes.outbound, parse(text), "type");
  if (event.variant !== "Response" || event.fields.errorInfo == null) return event;
  const { errorInfo, ...fields } = event.fields;
  return { variant: "Response", fields, error: decode(shapes.errors, errorInfo, "code") };
}

export function writeEvent({ variant, fields, error }: Event) {
  return stringify({ type: tag(variant), ...fields,
    ...(error && { errorInfo: { code: tag(error.variant), ...error.fields } }) });
}

// LF counts against both limits. Prime processes a final unterminated line at EOF.
export class Lines {
  private pending = 0;
  private ended = false;
  private bytes: Uint8Array;
  private utf8 = new TextDecoder("utf-8", { fatal: true });
  constructor(private policy: "codedive" | "prime" = "codedive") {
    this.bytes = new Uint8Array(policy === "codedive" ? frameLimit : primeLimit);
  }
  push(chunk: Uint8Array, line: (text: string) => void) {
    if (this.ended) throw Error("closed");
    for (const b of chunk) {
      if (this.pending === this.bytes.length) this.close("oversize");
      this.bytes[this.pending++] = b;
      if (b === 10) {
        const text = this.utf8.decode(this.bytes.subarray(0, this.pending - 1));
        this.pending = 0;
        line(text);
      } else if (this.policy === "codedive" && this.pending === frameLimit) this.close("oversize");
    }
  }
  end(): string | undefined {
    if (this.ended) throw Error("closed");
    this.ended = true;
    if (!this.pending) return;
    if (this.policy === "codedive") throw Error("incomplete frame");
    return this.utf8.decode(this.bytes.subarray(0, this.pending));
  }
  private close(reason: string): never {
    this.ended = true;
    throw Error(reason);
  }
}
