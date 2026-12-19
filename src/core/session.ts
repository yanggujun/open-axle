/**
 * Session model for a single activated model.
 *
 * A *session* (id prefixed `ssn-`) groups every *conversation* (id prefixed
 * `cvs-`) produced while a model is activated. A conversation is created when
 * the user enters a new message; it holds one *turn* (a.k.a. chat) per
 * request/response exchange, and all turns of a conversation share the same
 * `msgId`. Each turn keeps the raw `messages` exchanged with the model so the
 * conduit protocol history can be replayed.
 *
 * Only one session is alive for a model at a time: the last session. Clicking
 * *clear* completes the ongoing session and starts a new one; *reload* does
 * not start a new session.
 */
// The protocol message type comes from the shared leaf module, so this file
// does not depend on the conduit (which in turn imports these session types).
import * as fs from 'fs';
import * as path from 'node:path';
import * as zlib from 'node:zlib';
import type { Protocol } from '../common/protocol';
import { generateMessageId } from '../common/id';
import { getAppHome } from './config';
import { logger } from './logger';
import { Attachment } from '../common/common';
import { TokenUsage, emptyTokenUsage, addTokenUsage } from '../common/token';

/**
 * Size limit of a model's live CSV store, in bytes, before a flush rolls it.
 *
 * A store that reaches this size is renamed to `<name>.0000001` (or the next
 * free number) before the new row is appended, so the live file stays small
 * and every write remains cheap.
 */
const MAX_STORE_BYTES = 1024 * 1024;

/**
 * Marker that prefixes an encoded session description in the CSV store.
 *
 * The description is the first turn request, i.e. arbitrary user text: written
 * raw it would need CSV quoting for every ',', quote or newline it happens to
 * contain, and a malformed row would split into the wrong columns. Base64 makes
 * it delimiter free.
 *
 * Rows written before descriptions were encoded hold the raw text, so the
 * marker is what tells the reader which of the two it is looking at - decoding
 * a legacy row would turn a readable description into noise.
 */
const DESCRIPTION_PREFIX = 'b64:';

/** Request half of a turn. */
export interface TurnRequest {
  content: string;
  attachments?: Attachment[] | null;
  from?: string;
}

export interface BinaryResponse {
  type: string;
  content: string;
}

/** Response half of a turn; `respId` is null for the completion api. */
export interface TurnResponse {
  respId: string | null;
  content: string;
  binary: BinaryResponse | null;
  /**
   * Token usage of this turn, as reported by the model. `null` until the
   * response is recorded, and also for turns stored before usage was tracked.
   */
  usage?: TokenUsage | null;
}

/** One request/response exchange (chat) of a conversation. */
export interface Turn {
  msgId: string;
  request: TurnRequest;
  response: TurnResponse;
  messages: Protocol[];
}

/** A conversation groups the turns that share one user message id. */
export interface Conversation {
  cvsId: string;
  turns: Turn[];
}

/** Top level session object, mirroring the session JSON scheme. */
export interface Session {
  sessionId: string;
  /**
   * ISO-8601 creation time of the session, e.g. `new Date().toISOString()`.
   * It is serialized with the session, so a restored session keeps the moment
   * it was originally created.
   */
  timestamp: string;
  conversations: Conversation[];
  /**
   * Whether this session already owns a record in the live CSV store.
   *
   * {@link AxleSession.save} sets it once the session reaches the store. An
   * already saved session always writes into the current file, overriding the
   * record it created there, so a repeated save can neither roll the store nor
   * append a duplicate row; only the first save checks for a roll.
   */
  saved?: boolean;
}

/**
 * Persisted summary of a session, without its payload.
 *
 * {@link AxleSession.getAll} returns these so a session list can be rendered
 * without unzipping every stored session.
 */
export interface SessionSummary {
  /** Id of the session, e.g. `ssn-...`. */
  sessionId: string;
  /** ISO-8601 creation time of the session. */
  timestamp: string;
  /**
   * First turn request of the session, truncated to 100 characters, as
   * human-readable text: decoded from the `b64:`-prefixed CSV column, while
   * rows written before descriptions were encoded pass through untouched.
   */
  description: string;
  /**
   * File name (no path) of the CSV store the summary was read from.
   *
   * Usually `<base64 model>.csv`, the live store; an archive
   * `<name>.csv.NNNNNNN` once {@link AxleSession.getAll} has been paged back
   * with a `currentFile`. Passing this value back reads the next older store.
   */
  fromFile: string;
  /**
   * Whether the store chain continues past {@link SessionSummary.fromFile}.
   *
   * A page read from the live store has more data when at least one archive
   * exists; a page read from an archive has more data when an OLDER archive
   * exists, so only the oldest archive reports false. The flag is uniform
   * within a page and is repeated on every summary of it.
   */
  hasMore: boolean;
}

/**
 * Wraps one session object and owns every mutation of it.
 *
 * The wrapped object is exposed as {@link AxleSession.session}. Creating an
 * instance without an existing session generates a fresh session id, and
 * {@link AxleSession.newConversation} generates the conversation id, so id
 * generation is never part of the public api.
 */
export class AxleSession {
  /** Cached CRC-32 lookup table, built lazily by {@link AxleSession.crcTable}. */
  private static crcLookup: Uint32Array | undefined;

  private model: string;
  /**
   * The wrapped session object.
   *
   * {@link AxleSession.flush} replaces it with a fresh empty session once the
   * current one has been persisted, so the following conversation starts its
   * own session instead of appending to the flushed one.
   */
  session: Session;

  /**
   * Wrap an existing session object, or create an empty session with a freshly
   * generated id and the current time when `session` is omitted.
   */
  constructor(model: string, session?: Session) {
    this.model = model;
    this.session = session ?? AxleSession.createSession();
  }

  /** Name of the model this session belongs to. */
  get modelName(): string {
    return this.model;
  }

  /** Id of the wrapped session. */
  get sessionId(): string {
    return this.session.sessionId;
  }

  /** Conversations of the wrapped session. */
  get conversations(): Conversation[] {
    return this.session.conversations;
  }

  /**
   * Create an empty conversation with a freshly generated id, append it to the
   * wrapped session and return it.
   */
  newConversation(): Conversation {
    const cvs: Conversation = { cvsId: AxleSession.generateId('cvs'), turns: [] };
    this.session.conversations.push(cvs);
    logger.log(`[${this.model}]: [session] ${this.sessionId}: new conversation ${cvs.cvsId}`);
    return cvs;
  }

  /**
   * Sum the token usage of every turn of the wrapped session.
   *
   * Turns that carry no usage (recorded before usage was tracked, or whose
   * response never arrived) count as zero. The cache-hit percentage is
   * recomputed from the ACCUMULATED totals rather than averaged per turn, so a
   * large- prompt turn weighs as much as it should.
   */
  totalUsage(): TokenUsage {
    const turns: Turn[] = [];
    for (const cvs of this.session.conversations) {
      for (const turn of cvs.turns) {
        turns.push(turn);
      }
    }
    return AxleSession.sumUsage(turns);
  }

  /**
   * Sum the token usage of the turns of the LATEST conversation only, i.e. the
   * conversation the agent is currently extending.
   *
   * A session holds one conversation per user message, so this is the figure
   * the UI shows as 'last conversation'. An empty session reports zero usage.
   */
  lastConversationUsage(): TokenUsage {
    const cvs = this.latestConversation();
    if (cvs === undefined) {
      return emptyTokenUsage();
    }
    return AxleSession.sumUsage(cvs.turns);
  }

  /**
   * The token usage of the LATEST COMPLETED turn of the session, i.e. the most
   * recent request/response exchange the agent recorded.
   *
   * This is the figure the UI shows as 'last turn'. While a turn is still in
   * progress its response has not been recorded yet, so the figures of the
   * previous turn are reported instead of a placeholder zero: the popup keeps
   * showing the last figure that was actually billed. A turn that carries no
   * usage (stored before usage was tracked) reports zero usage, as does a
   * session without any recorded response.
   */
  lastTurnUsage(): TokenUsage {
    for (let index = this.session.conversations.length - 1; index >= 0; index--) {
      const cvs = this.session.conversations[index];
      for (let turnIndex = cvs.turns.length - 1; turnIndex >= 0; turnIndex--) {
        const turn = cvs.turns[turnIndex];
        if (!AxleSession.hasResponse(turn)) {
          continue;
        }
        return turn.response.usage ?? emptyTokenUsage();
      }
    }
    return emptyTokenUsage();
  }

  /**
   * Whether the response half of `turn` has already been recorded.
   *
   * {@link appendRequest} creates the turn with `respId: null`, empty content,
   * no binary and no usage, so that combination means the turn is still in
   * progress. `respId` alone cannot tell: the completion api keeps it null even
   * for a recorded response.
   */
  private static hasResponse(turn: Turn): boolean {
    return turn.response.content !== '' || turn.response.binary !== null || (turn.response.usage ?? null) !== null;
  }

  /**
   * Fold the token usage of `turns` into one {@link TokenUsage}.
   *
   * `addTokenUsage` adds one turn at a time and recomputes the cache-hit
   * percentage from the running totals, so the sum is order independent and a
   * turn without usage simply counts as zero. Shared by {@link totalUsage} and
   * {@link lastConversationUsage} so both report the identical shape.
   */
  private static sumUsage(turns: Turn[]): TokenUsage {
    let total = emptyTokenUsage();
    for (const turn of turns) {
      const usage = turn.response?.usage;
      if (!usage) {
        continue;
      }
      total = addTokenUsage(total, usage);
    }
    return total;
  }

  /** Append an existing conversation to the wrapped session and return it. */
  appendConversation(cvs: Conversation): Conversation {
    this.session.conversations.push(cvs);
    logger.log(`[${this.model}]: [session] ${this.sessionId}: appended conversation ${cvs.cvsId} (${cvs.turns.length} turn(s))`);
    return cvs;
  }

  /**
   * Append the request half of a turn to the latest conversation.
   *
   * The turn is appended as the latest turn of the latest conversation, so
   * `msgId` identifies the turn that the following {@link appendResponse} and
   * {@link appendMessage} calls must refer to. When the session has no
   * conversation yet, a new one is created first. The response starts as
   * `respId: null` with empty content, so the turn exists as soon as the
   * request is sent.
   */
  appendRequest(msgId: string, request: string, attachments: Attachment[] | null, from: string): Turn {
    const cvs = this.latestConversation() ?? this.newConversation();
    const turn: Turn = {
      msgId,
      request: { content: request, attachments: attachments ?? null, from: from },
      response: { respId: null, content: '', binary: null, usage: null },
      messages: [],
    };
    cvs.turns.push(turn);
    logger.log(`[${this.model}]: [session] ${this.sessionId}: append request ${msgId} to ${cvs.cvsId} (${request.length} chars)`);
    return turn;
  }

  /**
   * Record the response of the latest turn.
   *
   * `msgId` must be the same id passed to {@link appendRequest}, otherwise an
   * error is thrown: a response can only be attached to the turn created by
   * its own request. `respId` stays null for the completion api.
   */
  appendResponse(
    msgId: string,
    respId: string | null,
    response: string,
    binary: BinaryResponse | null,
    usage?: TokenUsage | null
  ): void {
    const turn = this.requireTurn(msgId);
    turn.response = { respId, content: response, binary: binary, usage: usage ?? null };
    logger.log(
      `[${this.model}]: [session] ${this.sessionId}: append response ${msgId} (respId=${respId ?? 'none'}, ${response.length} chars${binary ? ', with binary' : ''}${usage ? `, tokens=${usage.totalTokens}` : ''})`
    );
  }

  /**
   * Append a raw protocol message to the latest turn.
   *
   * The turn is resolved from `protocol.id`, which must be the same id passed
   * to {@link appendRequest}, otherwise an error is thrown: messages can only
   * be attached to the turn they belong to. A protocol without an id is not
   * recorded.
   */
  appendMessage(protocol: Protocol): void {
    if (protocol.id) {
      const turn = this.requireTurn(protocol.id);
      turn.messages.push(protocol);
      logger.log(
        `[${this.model}]: [session] ${this.sessionId}: append message ${protocol.id} (format=${protocol.format || 'none'})`
      );
    }
  }

  /**
   * Delete the turn carrying `msgId` from the wrapped session.
   *
   * Conversations are scanned in order because `msgId` identifies a turn
   * session wide, and the first match is removed from its conversation. The
   * conversation itself is kept even when it becomes empty, so the ids already
   * handed out stay valid and a later {@link appendRequest} simply adds a new
   * turn to it. Returns false when no turn matches, which keeps a stale delete
   * from throwing.
   */
  deleteTurn(msgId: string): boolean {
    for (const cvs of this.session.conversations) {
      const index = cvs.turns.findIndex((turn) => turn.msgId === msgId);
      if (index !== -1) {
        cvs.turns.splice(index, 1);
        logger.log(`[${this.model}]: [session] ${this.sessionId}: deleted turn ${msgId} from ${cvs.cvsId}`);
        return true;
      }
    }
    logger.log(`[${this.model}]: [session] ${this.sessionId}: no turn to delete for ${msgId}`);
    return false;
  }

  /** Serialize the wrapped session to the session JSON scheme. */
  serialize(): string {
    return JSON.stringify(this.session);
  }

  /**
   * Durably record the wrapped session in its CSV store, in place.
   *
   * The store lives in `<appHome>/.storage` and is named after the base64 of
   * the model name, so every model keeps its own file. Each record carries the
   * session id, its creation timestamp, a short description (the first turn
   * request, truncated to 100 characters, base64 encoded so it never needs CSV
   * escaping) and the session payload: the
   * session JSON zipped and base64 encoded. The header row is written only
   * when the file is created, and an empty session is never written.
   *
   * A session may be saved many times, so it owns at most ONE record: the first
   * save appends the record (archiving a store that reached
   * {@link MAX_STORE_BYTES} first), while every later save overrides that same
   * record with the newest payload instead of adding a duplicate. Only the
   * first save may roll the store - {@link AxleSession.session} carries `saved`
   * to remember it - so a repeated save can never move the file it is editing.
   *
   * Unlike {@link AxleSession.flush}, the wrapped session is kept as is, so the
   * caller can go on extending it and save again later. An empty session has
   * nothing to persist and is left untouched.
   */
  save(): void {
    const first = this.firstTurn();
    if (first === undefined) {
      logger.log(`[${this.model}]: [session] ${this.sessionId}: save skipped, the session has no turn`);
      return;
    }

    const folder = path.join(getAppHome(), '.storage');
    if (!fs.existsSync(folder)) {
      fs.mkdirSync(folder, { recursive: true });
    }

    // base64url keeps the name filesystem safe: standard base64 may contain
    // '/', which would be read as a path separator.
    const encoded = Buffer.from(this.model, 'utf-8').toString('base64url');
    const target = path.join(folder, `${encoded}.csv`);

    const description = first.request.content.slice(0, 100);
    // Stored base64 encoded: the description is free user text, and an encoded
    // field can never contain the ',' that separates CSV columns.
    const encodedDescription = AxleSession.encodeDescription(description);
    const content = AxleSession.zip(`${this.sessionId}.json`, this.serialize()).toString('base64');
    // No usage column: each turn's token usage is a field of the turn itself
    // (turn.response.usage) and therefore travels inside the zipped session
    // payload, so the CSV keeps its original four columns.
    const row = [this.sessionId, this.session.timestamp, encodedDescription, content].map(AxleSession.csvField);
    const line = `${row.join(',')}\n`;

    // Only the FIRST save of a session may roll the store: once saved, the id
    // already owns a record, so later saves must keep writing into the current
    // file and override that record in place.
    const roll = this.session.saved !== true;
    this.writeRow(target, line, roll);
    this.session.saved = true;
    logger.log(
      `[${this.model}]: [session] ${this.sessionId}: saved to ${target} (description='${description}', ${line.length} chars)`
    );
  }

  /**
   * Persist the wrapped session with {@link AxleSession.save}, then move on to
   * a fresh empty session.
   *
   * Same persistence as {@link AxleSession.save}, plus the wrapper switches to
   * a new session afterwards, so a flushed session is never extended by later
   * turns. An empty session has nothing to persist and is left untouched.
   */
  flush(): void {
    const first = this.firstTurn();
    if (first === undefined) {
      logger.log(`[${this.model}]: [session] ${this.sessionId}: flush skipped, the session has no turn`);
      return;
    }

    this.save();

    // Start a fresh session so later turns never extend the persisted one.
    this.session = AxleSession.createSession();
  }

  /**
   * Encode a session description for the CSV store.
   *
   * The description is the first turn request, i.e. arbitrary user text, which
   * may contain the ',' that separates CSV columns, quotes, or line breaks.
   * Base64 maps any input onto a delimiter-free alphabet, so the field needs no
   * quoting and cannot split a row into the wrong columns.
   *
   * The result carries {@link DESCRIPTION_PREFIX} so a reader can tell an
   * encoded field from the raw text of rows written before this encoding.
   */
  private static encodeDescription(description: string): string {
    return `${DESCRIPTION_PREFIX}${Buffer.from(description, 'utf-8').toString('base64')}`;
  }

  /**
   * Decode a description column back to readable text.
   *
   * A field without {@link DESCRIPTION_PREFIX} is a row written before
   * descriptions were encoded: it already holds the raw text, so it is returned
   * untouched instead of being decoded into noise.
   */
  private static decodeDescription(field: string): string {
    if (!field.startsWith(DESCRIPTION_PREFIX)) {
      return field;
    }
    const payload = field.slice(DESCRIPTION_PREFIX.length);
    return Buffer.from(payload, 'base64').toString('utf-8');
  }

  /**
   * Write one row to a model's CSV store, overriding the session's own record.
   *
   * `roll` decides whether a full store is archived first: {@link AxleSession.save}
   * passes true only for the first save of a session, so a later save can never
   * move the store it is about to edit. The roll happens BEFORE the write on
   * purpose: archiving afterwards would leave the row just written inside the
   * archive, while rolling first guarantees the newest row lands in the live file
   * that read/load/getAll scan.
   *
   * A record already carrying {@link AxleSession.sessionId} is overridden in
   * place by {@link AxleSession.replaceRow}, so saving the same session twice
   * keeps one record instead of appending a duplicate; when no such record
   * exists the line is appended instead. A store that is missing - the usual
   * case right after a roll - is created together with the CSV header row.
   */
  private writeRow(target: string, line: string, roll: boolean): void {
    if (roll) {
      this.rollIfNeeded(target);
    }

    if (!fs.existsSync(target)) {
      fs.writeFileSync(target, `sessionid,timestamp,description,content\n${line}`, 'utf-8');
      return;
    }

    if (this.replaceRow(target, line)) {
      return;
    }
    fs.appendFileSync(target, line, 'utf-8');
  }

  /**
   * Override the record of the wrapped session in a CSV store, in place.
   *
   * The store is parsed, the row whose first field equals
   * {@link AxleSession.sessionId} is swapped for the fields of `line`, and the
   * whole file is written back with every field re-encoded by
   * {@link AxleSession.csvField}: the row order and the header row are kept, so
   * the store stays a valid CSV and no duplicate record appears.
   *
   * Returns false - leaving the store untouched - when the session has no
   * record there yet, which is the case of a first save that the caller handles
   * by appending.
   */
  private replaceRow(target: string, line: string): boolean {
    const rows = AxleSession.parseCsv(fs.readFileSync(target, 'utf-8'));
    // `line` is a single CSV row, so parsing it yields exactly one row.
    const next = AxleSession.parseCsv(line)[0];
    if (next === undefined) {
      return false;
    }

    let replaced = false;
    for (let index = 0; index < rows.length; index++) {
      const row = rows[index];
      // The header row never matches, as its first field is "sessionid".
      if (row.length >= 4 && row[0] === this.sessionId) {
        rows[index] = next;
        replaced = true;
        break;
      }
    }
    if (!replaced) {
      return false;
    }

    const output = rows.map((row) => row.map((field) => AxleSession.csvField(field)).join(','));
    fs.writeFileSync(target, `${output.join('\n')}\n`, 'utf-8');
    logger.log(`[${this.model}]: [session] ${this.sessionId}: overrode its record in ${target}`);
    return true;
  }

  /**
   * Archive the CSV store once it reached {@link MAX_STORE_BYTES}.
   *
   * The store is renamed to `<name>.csv.0000001`, `<name>.csv.0000002`, ... The next
   * number is one past the HIGHEST suffix already on disk rather than a count
   * of the archives, so deleting an archive by hand can never make a later roll
   * overwrite one that is still there.
   *
   * The prefix compared against carries the trailing dot of the store name, so
   * `<name>.csv` never matches itself and only its archives are considered.
   */
  private rollIfNeeded(target: string): void {
    if (!fs.existsSync(target)) {
      return;
    }
    if (fs.statSync(target).size < MAX_STORE_BYTES) {
      return;
    }

    const folder = path.dirname(target);
    const base = path.basename(target);
    // One past the HIGHEST archive already on disk, using the helper the paging
    // scan shares; an infinite limit means "no upper bound".
    const next = this.archiveNumberBelow(folder, base, Number.POSITIVE_INFINITY) + 1;

    const archive = path.join(folder, `${base}.${String(next).padStart(7, '0')}`);
    fs.renameSync(target, archive);
    logger.log(
      `[${this.model}]: [session] store ${target} reached ${MAX_STORE_BYTES} bytes, archived as ${archive}`
    );
  }

  /**
   * Read a stored session WITHOUT touching this wrapper.
   *
   * Unlike {@link AxleSession.load}, this is a pure read: the record carrying
   * `sessionId` is located in the model's CSV store, its payload is base64
   * decoded, unzipped and validated, and the resulting session object is
   * returned as is. Nothing is assigned to {@link AxleSession.session}, no id
   * is generated and nothing is flushed, so a caller can inspect a stored
   * session without switching to it or disturbing the current one.
   *
   * The ACTIVE session of this wrapper - the one whose id is `this.sessionId` -
   * is returned straight from memory, without touching the store: it has no row
   * of its own until it is flushed, yet {@link AxleSession.getAll} lists it, so
   * the entry the caller was just shown stays openable. Every other id is read
   * from a store as described below.
   *
   * Records are appended in write order, so the LATEST record of a session
   * sits at the highest index: the rows are walked backwards and the FIRST
   * match wins, leaving the older duplicates unexamined. Returns `undefined`
   * when the store does not exist or the id is not in it; throws when the
   * record exists but its payload does not match the session scheme.
   *
   * `fromFile` selects WHICH store of the model's chain is read: omitted reads
   * the live store, while a store name reported by {@link AxleSession.getAll}
   * (`SessionSummary.fromFile`) reads that archive instead - so a session that
   * was listed from an archive stays readable. A name that is not a store of
   * this model is refused instead of being opened.
   */
  read(sessionId: string, fromFile?: string): Session | undefined {
    // The ACTIVE session has no row of its own: the store only learns about it
    // when it is flushed. It is listed anyway (see getAll), so a caller reading
    // the entry it was just shown must be answered from memory instead of being
    // sent to a store that cannot contain it yet.
    if (sessionId === this.sessionId) {
      logger.log(`[${this.model}]: [session] ${this.model}: read ${sessionId} served from the active session`);
      return this.session;
    }

    const folder = path.join(getAppHome(), '.storage');
    const encoded = Buffer.from(this.model, 'utf-8').toString('base64url');
    const live = `${encoded}.csv`;
    // Only stores of THIS model may be read: the live store or one of its
    // archives. The name is reduced to its base name first, so a value coming
    // back from a listing can never point outside the storage folder.
    const name = fromFile ? path.basename(fromFile) : live;
    if (!name.startsWith(live)) {
      logger.log(`[${this.model}]: [session] ${this.model}: read ${sessionId} skipped, ${name} is not a store of this model`);
      return undefined;
    }
    const target = path.join(folder, name);
    if (!fs.existsSync(target)) {
      logger.log(`[${this.model}]: [session] ${this.model}: read ${sessionId} skipped, no store at ${target}`);
      return undefined;
    }

    const rows = AxleSession.parseCsv(fs.readFileSync(target, 'utf-8'));
    let payload: string | undefined;
    // Records are appended in write order, so the LATEST record of a session
    // sits at the highest index; scanning backwards stops at the first match.
    for (let index = rows.length - 1; index >= 0; index--) {
      const row = rows[index];
      // The header row never matches, as its first field is "sessionid".
      if (row.length >= 4 && row[0] === sessionId) {
        payload = row[3];
        break;
      }
    }
    if (payload === undefined) {
      logger.log(`[${this.model}]: [session] ${this.model}: read ${sessionId} skipped, no record with that id in ${target}`);
      return undefined;
    }

    const json = AxleSession.unzip(Buffer.from(payload, 'base64'));
    const data = JSON.parse(json);
    if (!AxleSession.isSession(data)) {
      throw new Error('Invalid session JSON: does not match the session scheme.');
    }
    logger.log(
      `[${this.model}]: [session] read ${sessionId} from ${target} (${data.conversations.length} conversation(s))`
    );
    return data;
  }

  /**
   * Restore a session that {@link AxleSession.flush} previously wrote.
   *
   * The CSV store of the model this instance belongs to is scanned for a
   * record carrying `sessionId`. The same id may appear in more than one record
   * (a flushed session that was extended and flushed again); records are
   * appended in write order, so the records are walked backwards and the FIRST
   * match wins. That makes the latest record for the id the one that is used,
   * and the older duplicates are never even examined. The payload of that
   * record is base64 decoded, unzipped and validated, and the resulting session
   * REPLACES the wrapped one, so the caller keeps using this wrapper.
   *
   * Replacing the wrapped session drops whatever was recorded since its last
   * flush, so the current session is flushed first: its data reaches the store
   * as its own record instead of being lost. An empty session has nothing to
   * persist, which makes that call a no-op. Because the store keeps one record
   * per flush, a later {@link AxleSession.flush} writes the restored session
   * out as a NEW record instead of editing the one it came from.
   *
   * Returns false - leaving the wrapped session untouched - when the store does
   * not exist or the id is not in it.
   */
  load(sessionId: string): boolean {
    const encoded = Buffer.from(this.model, 'utf-8').toString('base64url');
    const target = path.join(getAppHome(), '.storage', `${encoded}.csv`);
    if (!fs.existsSync(target)) {
      logger.log(`[${this.model}]: [session] load ${sessionId} skipped, no store at ${target}`);
      return false;
    }

    const rows = AxleSession.parseCsv(fs.readFileSync(target, 'utf-8'));
    let payload: string | undefined;
    // Records are appended in write order, so the LATEST record of a session
    // sits at the highest index. Scanning backwards and stopping at the first
    // match therefore picks the most recent record for `sessionId`, and the
    // older duplicates never even get looked at.
    for (let index = rows.length - 1; index >= 0; index--) {
      const row = rows[index];
      // The header row never matches, as its first field is "sessionid".
      if (row.length >= 4 && row[0] === sessionId) {
        payload = row[3];
        break;
      }
    }
    if (payload === undefined) {
      logger.log(`[${this.model}]: [session] load ${sessionId} skipped, no record with that id in ${target}`);
      return false;
    }

    const json = AxleSession.unzip(Buffer.from(payload, 'base64'));
    const data = JSON.parse(json);
    if (!AxleSession.isSession(data)) {
      throw new Error('Invalid session JSON: does not match the session scheme.');
    }
    // The wrapped session is about to be replaced, so hand its turns to the
    // store first; overwriting them without a flush would lose the data.
    logger.log(`[${this.model}]: [session] flushing the current session ${this.sessionId} before loading ${sessionId}`);
    this.flush();
    const turns = data.conversations.reduce((sum, cvs) => sum + cvs.turns.length, 0);
    this.session = data;
    const previousId = this.session.sessionId;
    this.session.sessionId = AxleSession.generateId('ssn');
    this.session.timestamp = new Date().toISOString();
    // The new id has no record of its own in the store, so the next save must
    // treat this session as never saved and check the store for a roll.
    this.session.saved = false;
    logger.log(
      `[${this.model}]: [session] loaded ${previousId} from ${target} (${data.conversations.length} conversation(s), ${turns} turn(s)), continuing as ${this.session.sessionId}`
    );
    return true;
  }

  /**
   * Resolve which CSV file of a model's store chain a listing should read.
   *
   * The chain runs live store first, then its archives from the newest to the
   * oldest. An empty `currentFile` means the live store, the live store's own
   * name means its newest archive, and an archive's name means the next older
   * archive. Returns `undefined` when nothing older exists, so the caller can
   * report the end of the list instead of reading an unrelated file.
   */
  private resolveStoreFile(folder: string, live: string, currentFile?: string): string | undefined {
    if (!currentFile) {
      return live;
    }

    if (currentFile === live) {
      const newest = this.archiveNumberBelow(folder, live, Number.POSITIVE_INFINITY);
      if (newest === 0) {
        return undefined;
      }
      return `${live}.${String(newest).padStart(7, '0')}`;
    }

    const value = AxleSession.archiveNumber(live, currentFile);
    if (value === undefined) {
      return undefined;
    }
    const older = this.archiveNumberBelow(folder, live, value);
    if (older === 0) {
      return undefined;
    }
    return `${live}.${String(older).padStart(7, '0')}`;
  }

  /**
   * Extract the archive number carried by a store file name.
   *
   * Returns the number of `<live>.NNNNNNN`, or `undefined` when `name` is not an
   * archive of `live` - which includes the live store itself, whose name has no
   * numeric tail, so it can never be mistaken for an archive.
   */
  private static archiveNumber(live: string, name: string): number | undefined {
    const prefix = `${live}.`;
    if (!name.startsWith(prefix)) {
      return undefined;
    }
    const suffix = name.slice(prefix.length);
    if (!/^\d+$/.test(suffix)) {
      return undefined;
    }
    return Number.parseInt(suffix, 10);
  }

  /**
   * Highest archive number of `live` that is strictly below `limit`, or 0.
   *
   * Shared by the rolling flush - which passes `Number.POSITIVE_INFINITY` to
   * learn the highest number in use and archive one past it - and by the paging
   * scan, which passes the current number to step one file older.
   */
  private archiveNumberBelow(folder: string, live: string, limit: number): number {
    if (!fs.existsSync(folder)) {
      return 0;
    }

    let best = 0;
    for (const entry of fs.readdirSync(folder)) {
      const value = AxleSession.archiveNumber(live, entry);
      if (value === undefined) {
        continue;
      }
      if (value >= limit) {
        continue;
      }
      if (value > best) {
        best = value;
      }
    }
    return best;
  }

  /**
   * List every session stored for the model this instance belongs to.
   *
   * The stores of a model form a CHAIN: the live `<base64 model>.csv` first,
   * then its archives `<name>.csv.0000001` ... `<name>.csv.NNNNNNN` from the
   * newest to the oldest. `currentFile` selects where to read:
   *   - omitted (or empty): the live store,
   *   - the live store's name: its newest archive,
   *   - an archive's name: the next older archive.
   * Every summary reports the file it came from in
   * {@link SessionSummary.fromFile}, so passing that value back reads the next
   * page; the list is empty once the chain is exhausted.
   *
   * Every summary also reports {@link SessionSummary.hasMore}, telling the
   * caller whether an OLDER store exists past the one just read: a page of the
   * live store says true when any archive exists, and a page of an archive says
   * true when a lower-numbered archive exists - so only `<name>.csv.0000001`
   * reports false. The flag is uniform within a page. An empty page carries no
   * flag at all, which is why callers should page with `fromFile` and treat an
   * empty result as the end.
   *
   * The page read from the LIVE store also carries the ACTIVE in-memory session,
   * i.e. the conversation the agent is still extending. It has no row of its
   * own until it is flushed, so the store alone cannot list it: the summary is
   * built from the session in memory and merged by session id, which keeps a
   * flushed row of the same id from being listed twice, and its later timestamp
   * sorts it FIRST. A session that recorded no turn is not listed. A page of an
   * ARCHIVE carries finished sessions only.
   *
   * Only the summary columns of the CSV are read, so no payload is unzipped and
   * the cost stays proportional to the number of rows. A session flushed more
   * than once is listed once, using its last (most complete) row, and the
   * result is sorted by timestamp descending so the newest session comes first.
   */
  getAll(currentFile?: string): SessionSummary[] {
    const folder = path.join(getAppHome(), '.storage');
    const encoded = Buffer.from(this.model, 'utf-8').toString('base64url');
    const live = `${encoded}.csv`;

    const name = this.resolveStoreFile(folder, live, currentFile);
    if (name === undefined) {
      const after = currentFile ? currentFile : 'the live store';
      logger.log(`[${this.model}]: [session] no older store to list after ${after}`);
      return [];
    }

    const target = path.join(folder, name);

    // Whether an OLDER store exists past the one being read. A page of the live
    // store asks whether ANY archive exists (an infinite limit); a page of an
    // archive asks whether a lower-numbered archive exists, which is exactly
    // the test that makes only `<name>.csv.0000001` end the chain.
    const limit = name === live ? Number.POSITIVE_INFINITY : AxleSession.archiveNumber(live, name);
    const hasMore = limit !== undefined && this.archiveNumberBelow(folder, live, limit) > 0;

    // Name of the store the rows come from, without its directory.
    const fromFile = path.basename(target);
    const summaries = new Map<string, SessionSummary>();

    if (fs.existsSync(target)) {
      const rows = AxleSession.parseCsv(fs.readFileSync(target, 'utf-8'));
      for (const row of rows) {
        // Skip the header row, which carries the column names.
        if (row.length < 4 || row[0] === 'sessionid') {
          continue;
        }
        summaries.set(row[0], {
          sessionId: row[0],
          timestamp: row[1],
          description: AxleSession.decodeDescription(row[2]),
          fromFile: fromFile,
          hasMore: hasMore,
        });
      }
    } else if (name !== live) {
      // A missing ARCHIVE ends the chain: there is nothing to list there and no
      // older store to point at. A missing LIVE store is not an error, since the
      // active session below is listed even before the first row is written.
      logger.log(`[${this.model}]: [session] no session store at ${target}`);
      return [];
    }

    // The page of the LIVE store also carries the ACTIVE session: it is the
    // newest one, but it has no row of its own until it is flushed, so a plain
    // read of the store cannot list it. Merging it by id keeps one entry per
    // session (a flushed row of the same id is replaced by this fuller one), and
    // its later timestamp lifts it to the top of the sorted result. An archive
    // page lists finished sessions only, so it stays untouched.
    if (name === live) {
      const active = this.activeSummary(fromFile, hasMore);
      if (active !== undefined) {
        summaries.set(active.sessionId, active);
      }
    }

    const result = Array.from(summaries.values()).sort((left, right) => right.timestamp.localeCompare(left.timestamp));
    logger.log(`[${this.model}]: [session] ${result.length} session(s) listed from ${target}`);
    return result;
  }

  /** The most recently appended conversation, if any. */
  private latestConversation(): Conversation | undefined {
    const count = this.session.conversations.length;
    if (count === 0) {
      return undefined;
    }
    return this.session.conversations[count - 1];
  }

  /** The most recently appended turn of the latest conversation, if any. */
  private latestTurn(): Turn | undefined {
    const cvs = this.latestConversation();
    if (cvs === undefined) {
      return undefined;
    }
    const count = cvs.turns.length;
    if (count === 0) {
      return undefined;
    }
    return cvs.turns[count - 1];
  }

  /**
   * The first turn of the session, if any.
   *
   * Conversations are scanned in order and the first non-empty one wins, so
   * the result is the oldest recorded exchange even when the opening
   * conversation never received a request.
   */
  private firstTurn(): Turn | undefined {
    for (const cvs of this.session.conversations) {
      if (cvs.turns.length > 0) {
        return cvs.turns[0];
      }
    }
    return undefined;
  }

  /**
   * Summarize the ACTIVE session, i.e. the one this wrapper is still extending.
   *
   * The store only learns about a session when it is flushed, so a conversation
   * still in progress has no row of its own and a plain read of the store could
   * not list it. {@link AxleSession.getAll} therefore asks for this summary and
   * merges it into the page of the live store: the row is built exactly like
   * the one {@link AxleSession.flush} writes, so the live entry looks like any
   * stored one, and its later timestamp sorts it first.
   *
   * A session that recorded no turn has nothing to summarize - the same reason
   * a flush skips it - so `undefined` is returned and nothing is listed.
   */
  private activeSummary(fromFile: string, hasMore: boolean): SessionSummary | undefined {
    const first = this.firstTurn();
    if (first === undefined) {
      return undefined;
    }

    const description = first.request.content.length > 100 ? (first.request.content.slice(0, 100) + '...') : first.request.content;
    return {
      sessionId: this.sessionId,
      timestamp: this.session.timestamp,
      description: description,
      fromFile: fromFile,
      hasMore: hasMore,
    };
  }

  /**
   * Render a value as one CSV field.
   *
   * Fields containing a comma, a double quote, CR or LF are wrapped in double
   * quotes and their quotes are doubled, as RFC 4180 requires; every other
   * value is written as is.
   */
  private static csvField(value: string): string {
    if (/[",\r\n]/.test(value)) {
      return `"${value.replace(/"/g, '""')}"`;
    }
    return value;
  }

  /**
   * Zip one text entry into an in-memory archive.
   *
   * The archive holds a single deflated entry named `entryName` and is laid
   * out exactly like a regular zip file: a local file header, the compressed
   * data, the central directory and the end-of-central-directory record, so
   * any standard unzip tool can open it. A hand-rolled writer keeps the
   * dependency list unchanged, since no zip library is installed.
   */
  private static zip(entryName: string, text: string): Buffer {
    const name = Buffer.from(entryName, 'utf-8');
    const data = zlib.deflateRawSync(Buffer.from(text, 'utf-8'));
    const crc = AxleSession.crc32(Buffer.from(text, 'utf-8'));
    const stamp = AxleSession.dosTimestamp(new Date());

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(stamp.time, 10);
    local.writeUInt16LE(stamp.date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);

    const localSize = local.length + name.length + data.length;

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt16LE(stamp.time, 12);
    central.writeUInt16LE(stamp.date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.length, 20);
    central.writeUInt32LE(data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt16LE(0, 30);
    central.writeUInt16LE(0, 32);
    central.writeUInt16LE(0, 34);
    central.writeUInt16LE(0, 36);
    central.writeUInt32LE(0, 38);
    central.writeUInt32LE(0, 42);

    const centralSize = central.length + name.length;

    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(0, 4);
    end.writeUInt16LE(0, 6);
    end.writeUInt16LE(1, 8);
    end.writeUInt16LE(1, 10);
    end.writeUInt32LE(centralSize, 12);
    end.writeUInt32LE(localSize, 16);
    end.writeUInt16LE(0, 20);

    return Buffer.concat([local, name, data, central, name, end]);
  }

  /**
   * Read the payload of a single-entry archive written by {@link AxleSession.zip}.
   *
   * The local file header is parsed to locate the compressed bytes, which are
   * then unpacked according to the compression method it records. Only the two
   * methods the writer emits are supported: stored and deflated.
   */
  private static unzip(archive: Buffer): string {
    if (archive.length < 30 || archive.readUInt32LE(0) !== 0x04034b50) {
      throw new Error('Invalid zip archive: the local file header is missing.');
    }
    const method = archive.readUInt16LE(8);
    const compressedSize = archive.readUInt32LE(18);
    const nameLength = archive.readUInt16LE(26);
    const extraLength = archive.readUInt16LE(28);
    const start = 30 + nameLength + extraLength;
    const data = archive.subarray(start, start + compressedSize);
    if (method === 0) {
      return data.toString('utf-8');
    }
    if (method === 8) {
      return zlib.inflateRawSync(data).toString('utf-8');
    }
    throw new Error(`Unsupported zip compression method "${method}".`);
  }

  /**
   * Split CSV text into rows of fields, following RFC 4180.
   *
   * Quoted fields may carry commas, newlines and doubled quotes, which are the
   * only escapes the format defines. A trailing newline does not produce an
   * extra empty row, so a file written by {@link AxleSession.flush} yields one
   * row per record.
   */
  private static parseCsv(text: string): string[][] {
    const rows: string[][] = [];
    let row: string[] = [];
    let field = '';
    let quoted = false;
    let index = 0;
    while (index < text.length) {
      const char = text[index];
      if (quoted) {
        if (char === '"') {
          if (text[index + 1] === '"') {
            field += '"';
            index += 2;
            continue;
          }
          quoted = false;
          index += 1;
          continue;
        }
        field += char;
        index += 1;
        continue;
      }
      if (char === '"') {
        quoted = true;
        index += 1;
        continue;
      }
      if (char === ',') {
        row.push(field);
        field = '';
        index += 1;
        continue;
      }
      if (char === '\n' || char === '\r') {
        row.push(field);
        rows.push(row);
        row = [];
        field = '';
        index += char === '\r' && text[index + 1] === '\n' ? 2 : 1;
        continue;
      }
      field += char;
      index += 1;
    }
    if (field.length > 0 || row.length > 0) {
      row.push(field);
      rows.push(row);
    }
    return rows;
  }

  /**
   * Convert a date to the MS-DOS time and date words used by the zip format.
   *
   * Both words pack the local wall-clock fields the classic format supports;
   * dates before 1980 are clamped to the epoch it can represent.
   */
  private static dosTimestamp(date: Date): { time: number; date: number } {
    const year = Math.max(date.getFullYear(), 1980);
    const time = (date.getHours() << 11) | (date.getMinutes() << 5) | Math.floor(date.getSeconds() / 2);
    const day = (year - 1980) << 9 | (date.getMonth() + 1) << 5 | date.getDate();
    return { time, date: day };
  }

  /** CRC-32 of a buffer, using the standard zip polynomial. */
  private static crc32(data: Buffer): number {
    const table = AxleSession.crcTable();
    let crc = 0xffffffff;
    for (let i = 0; i < data.length; i++) {
      crc = table[(crc ^ data[i]) & 0xff] ^ (crc >>> 8);
    }
    return (crc ^ 0xffffffff) >>> 0;
  }

  /** Build the CRC-32 lookup table once and reuse it. */
  private static crcTable(): Uint32Array {
    if (AxleSession.crcLookup !== undefined) {
      return AxleSession.crcLookup;
    }
    const table = new Uint32Array(256);
    for (let i = 0; i < 256; i++) {
      let value = i;
      for (let bit = 0; bit < 8; bit++) {
        value = (value & 1) === 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
      }
      table[i] = value >>> 0;
    }
    AxleSession.crcLookup = table;
    return table;
  }

  /**
   * Resolve the latest turn and assert it belongs to `msgId`, throwing when the
   * session has no turn yet or when the ids do not match.
   */
  private requireTurn(msgId: string): Turn {
    const turn = this.latestTurn();
    if (turn === undefined) {
      throw new Error(`The session has no turn to attach to.`);
    }
    if (turn.msgId !== msgId) {
      throw new Error(
        `msgId mismatch, the latest turn belongs to "${turn.msgId}" but "${msgId}" was given.`,
      );
    }
    return turn;
  }

  /** Type guard checking that a value structurally matches the session scheme. */
  static isSession(value: unknown): value is Session {
    if (value == null || typeof value !== 'object') {
      return false;
    }
    const candidate = value as Session;
    if (typeof candidate.sessionId !== 'string' || typeof candidate.timestamp !== 'string' || !Array.isArray(candidate.conversations)) {
      return false;
    }
    for (const cvs of candidate.conversations) {
      if (cvs == null || typeof cvs.cvsId !== 'string' || !Array.isArray(cvs.turns)) {
        return false;
      }
      for (const turn of cvs.turns) {
        if (turn == null || typeof turn.msgId !== 'string') {
          return false;
        }
        if (!AxleSession.isTurnRequest(turn.request) || !AxleSession.isTurnResponse(turn.response)) {
          return false;
        }
        if (!Array.isArray(turn.messages)) {
          return false;
        }
      }
    }
    return true;
  }

  /** Type guard for the request half of a turn. */
  static isTurnRequest(value: unknown): value is TurnRequest {
    if (value == null || typeof value !== 'object') {
      return false;
    }
    return typeof (value as TurnRequest).content === 'string';
  }

  /** Type guard for the response half of a turn. */
  static isTurnResponse(value: unknown): value is TurnResponse {
    if (value == null || typeof value !== 'object') {
      return false;
    }
    const candidate = value as TurnResponse;
    if (candidate.respId !== null && typeof candidate.respId !== 'string') {
      return false;
    }
    return typeof candidate.content === 'string';
  }

  /** Parse a session JSON document, throwing when it does not match the scheme. */
  static parse(model: string, json: string): AxleSession {
    const data = JSON.parse(json);
    if (!AxleSession.isSession(data)) {
      throw new Error('Invalid session JSON: does not match the session scheme.');
    }
    return new AxleSession(model, data);
  }

  /**
   * Build an empty session with a freshly generated id and the current time.
   *
   * Both the constructor and {@link AxleSession.flush} start from this shape,
   * so id generation and timestamping stay in one place.
   */
  private static createSession(): Session {
    return {
      sessionId: AxleSession.generateId('ssn'),
      timestamp: new Date().toISOString(),
      conversations: [],
      saved: false,
    };
  }

  /** Build an id in the `<prefix>-<id>` format with the shared id generator. */
  private static generateId(prefix: string): string {
    return `${prefix}-${generateMessageId()}`;
  }
}
