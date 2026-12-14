/**
 * Typed helpers for the daemon's Library API (`/api/open-artifacts.*`), as the Shell and
 * the home page call it from the daemon's own origin: reads are `GET`,
 * writes are `POST` with a JSON body (same-origin writes need no token).
 */

import {
  LIBRARY_ROUTES,
  SAMPLE_LIBRARY_ROUTES,
  SHARES_ROUTES,
  SITES_ROUTES,
  type ArtifactDetail,
  type ArtifactView,
  type AskRequest,
  type AssignArtifactResult,
  type FoldersResponse,
  type SessionModelsResult,
  type StartSessionResult,
  type HarnessesResponse,
  type CreateArtifactRequest,
  type GrantsAnswerRequest,
  type GrantsListResponse,
  type GrantsRevokeRequest,
  type LibraryEvent,
  type ModelsCatalogResponse,
  type ModelsListResponse,
  type ModelsSetRequest,
  type ModelsTestRequest,
  type ModelsTestResult,
  type OpenArtifactsErrorCode,
  type RuntimeStatus,
  type RuntimeUpdateResult,
  type ShareFacts,
  type ShareRequest,
  type ShareSettingsRequest,
  type ShareStartRequest,
  type ShareView,
  type SharesView,
  type SiteProbe,
  type SiteSignInResult,
  type SiteSignInStart,
  type SitesView,
  type SyncMode,
  type ShellBoot,
  type TypesNewRequest,
  type TypesNewResponse,
  type TypesResponse,
  type TypePackagePreview,
  type TypesSettingResponse,
  type ThumbnailPickRequest,
  type ThumbnailViewRequest,
  type UpdateArtifactRequest,
  type UsageSummaryResponse,
  type WebShareAccountView,
  type WebShareErrorDetail,
  type WebShareFacts,
  type WebShareSignInStart,
  type WebShareStatusView,
  type WebShareUser,
  WEB_SHARE_ROUTES,
} from '@openartifactsai/protocol';
import { BOOT_TIMEOUT_MS } from '../shell/preboot.ts';
import type { CloudInfo, ConnectStart, ConnectWait, PublishResult, RemoteInfo, RemotesAnswer } from './publish.ts';
import { browserEnv, sharedStream, type SharedStreamEnv } from './shared-events.ts';

/** A failed Library API call: the daemon's `{ code, message, fix? }` and the HTTP status. */
export class ApiError extends Error {
  /** The protocol error code (`not_found`, `unsupported`…). */
  readonly code: OpenArtifactsErrorCode;
  /** HTTP status of the answer (0 when the request did not reach the daemon). */
  readonly status: number;
  /** What the caller can do about it, when the daemon said. */
  readonly fix: string | undefined;
  /** What the daemon sent beside the code (`current`): a share service refusal's limit, value, `retry_after`… */
  readonly current: (WebShareErrorDetail & Record<string, unknown>) | undefined;

  constructor(code: OpenArtifactsErrorCode, message: string, status: number, fix?: string, current?: Record<string, unknown>) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.status = status;
    this.fix = fix;
    this.current = current;
  }
}

/** The `fetch` the helpers use; tests pass a fake. */
export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/**
 * `POST /api/open-artifacts.artifacts.ask`'s answer: how the message reached the owner
 * session (`live` or `wait`: delivered; `inbox`: waits for its next turn).
 * Not in `@openartifactsai/protocol` yet.
 */
export interface AskResult {
  via: 'live' | 'wait' | 'inbox' | (string & {});
  status?: string;
  /** The request's id: `request/state` and the artifact's `requests` say where it stands by it. */
  id?: string;
  /** For `inbox`: the daemon nudged the idle session so a turn starts now. */
  nudged?: boolean;
}

/** `POST /api/open-artifacts.artifacts.delete`'s answer. Not in `@openartifactsai/protocol` yet. */
export interface DeleteResult {
  deleted: string;
  /** The folder, which stays on disk. */
  folderKept: string;
  /**
   * The artifact was shared to the web: its link stays live (the record is in the trash, and only the person stops a
   * share), and where to stop it. Absent: it was not shared.
   */
  webShare?: { url: string; manage: string };
}

/** `POST /api/open-artifacts.artifacts.open`'s answer (used by the Shell's dev boot). Not in `@openartifactsai/protocol` yet. */
export interface OpenResult {
  view_url: string;
  page: string;
  page_url: string;
  shownInHarness?: boolean;
}

/** The Library API calls the Shell and the home page make. */
export interface LibraryApi {
  /** `GET artifacts`: every artifact. */
  artifacts(): Promise<ArtifactView[]>;
  /** `GET folders`: the folders this person can open. */
  folders(): Promise<FoldersResponse>;
  /** `GET artifact?id=`: one artifact with its folder size. */
  artifact(id: string): Promise<ArtifactDetail>;
  /** `GET types`: the installed types and their roots. */
  types(): Promise<TypesResponse>;
  /** `POST types.new`: makes a starter type (the person's own, from the home page's "New type"). */
  typesNew(request: TypesNewRequest): Promise<TypesNewResponse>;
  /** `POST types.enable` / `types.disable`: turns a type on or off. */
  typesEnable(id: string, enabled: boolean): Promise<TypesSettingResponse>;
  /** `POST types.trust`: trusts a project folder's types (or stops). */
  typesTrust(dir: string, trusted: boolean): Promise<TypesSettingResponse>;
  /** `POST types.preview`: a package read and checked (a file's bytes, or an https address), kept for the install. */
  typesPreview(request: { url: string; as?: string } | { name: string; data: string; as?: string }): Promise<TypePackagePreview>;
  /** `POST types.install`: installs the package the preview of `sha256` kept. */
  typesInstall(sha256: string, as?: string): Promise<{ id: string; version: string }>;
  /** `POST types.uninstall`: removes an installed type (its artifacts stay). */
  typesUninstall(id: string): Promise<{ id: string; removed: true }>;
  /** `POST types.update`: without `sha256`, the preview of what its source holds now; with it, installs that preview. */
  typesUpdate(id: string, sha256?: string): Promise<TypePackagePreview & { id: string }>;
  /**
   * `GET types.sites[?remote=]`: the types on each connected site (or that one) and how each stands here, as the daemon
   * sent it: read it with `typesSitesOf` (`connected-site-types.ts`). It waits for the slowest site (each has a limit).
   */
  typesSites(remote?: string): Promise<unknown>;
  /** `GET artifact.share?id=`: sharing state; throws `unsupported` for a type that cannot share. */
  share(id: string): Promise<ShareView>;
  /** `POST artifact.share`: changes sharing and answers the new state. */
  setShare(request: ShareRequest): Promise<ShareView>;
  /** `POST artifacts.create` (`blank: true`: it comes back with its type's starting files, not empty). */
  create(request: CreateArtifactRequest): Promise<ArtifactView>;
  /** `POST artifacts.blank`: an empty artifact's type server writes its starting files. */
  blank(id: string): Promise<ArtifactView>;
  /** `POST artifacts.update`: rename or pin. */
  update(request: UpdateArtifactRequest): Promise<ArtifactView>;
  /** `POST artifacts.duplicate`: the copy. */
  duplicate(id: string, name?: string): Promise<ArtifactView>;
  /** `POST artifacts.thumbnail.pick`: the thumbnail the person chose (a JPEG `data:` URL), or with `null` the captured one again. */
  pickThumbnail(id: string, picture: string | null): Promise<ArtifactView>;
  /** `POST artifacts.thumbnail.view`: a PNG of the artifact's page at the person's view size and place. */
  thumbnailView(request: ThumbnailViewRequest): Promise<Blob>;
  /** `POST artifacts.delete`: drops the record, keeps the folder. */
  remove(id: string): Promise<DeleteResult>;
  /** `POST artifacts.restore`: brings back a record just deleted (on a cloud host: takes it out of the trash). */
  restore(id: string): Promise<ArtifactView>;
  /** `GET artifacts?trashed=1` (a cloud host): the person's artifacts in the trash. */
  trashed(): Promise<ArtifactView[]>;
  /** `POST artifacts.purge` (a cloud host): deletes a trashed artifact for good; 501 where the host cannot. */
  purge(id: string): Promise<{ purged: string }>;
  /** `POST artifacts.ask`: a message to the owner agent. */
  ask(request: AskRequest): Promise<AskResult>;
  /** `GET harnesses`: the agent apps and the sessions the daemon knows (`sessions[].live`: online now). */
  harnesses(): Promise<HarnessesResponse>;
  /** `POST artifacts.assign`: the person hands an artifact no session owns to a session online now, or to one the daemon lists as `recent` and wakes. */
  assign(id: string, session: string, move?: boolean): Promise<AssignArtifactResult>;
  /**
   * `POST artifacts.start`: the person has a connected app (`adapter`: its connection, `caps.sessions.start`) start a
   * new session for an artifact no session owns; `text` is the session's first message, `on` the model and reasoning
   * effort the person picked from {@link Api.sessionModels}. `on.move` (and `assign`'s `move`): the artifact has an
   * owner session, which it leaves.
   */
  start(id: string, adapter: string, text?: string, on?: { model?: string; effort?: string; move?: boolean }): Promise<StartSessionResult>;
  /**
   * `GET harnesses.models?adapter=`: the models a new session of that connected app can run on, with the reasoning
   * efforts each offers. None listed (also by a daemon without the route): the session starts on the app's default.
   */
  sessionModels(adapter: string): Promise<SessionModelsResult>;
  /** `POST artifacts.open`: starts the page without telling a harness. */
  open(id: string): Promise<OpenResult>;
  /**
   * `GET artifacts.boot?id=`: the Shell's finished boot, once the page is open (which can take a while: up to
   * {@link BOOT_TIMEOUT_MS}). `fresh` opens the page again instead of taking the open the Shell's page started.
   */
  boot(id: string, options?: { fresh?: boolean }): Promise<ShellBoot>;
  /** `GET remotes`: the sites this computer publishes to, what each keeps in sync, and publishing by itself (`cloud`). */
  remotes(): Promise<RemotesAnswer>;
  /** `POST cloud.settings`: the default site and whether new artifacts are published by themselves (a person's choice). */
  cloudSettings(patch: { default?: string | null; publish?: 'auto' | 'manual' }): Promise<{ cloud: CloudInfo }>;
  /** `POST remotes.add`: starts connecting a site (a code to approve there). The panel shows the approval link, so the daemon opens no browser window. */
  connect(name: string, host: string): Promise<ConnectStart>;
  /** `POST remotes.add.cancel`: stops a connect waiting for approval (the daemon stops asking the site). */
  connectCancel(name: string): Promise<{ name: string; cancelled: boolean }>;
  /** `POST remotes.add.wait`: waits up to `ms` for the approval; a refusal or a code that ran out is thrown. */
  connectWait(name: string, ms: number): Promise<ConnectWait>;
  /**
   * `POST artifacts.publish`: publishes an artifact to a site. `data: true` is the person's word that a dashboard's
   * live data goes with it (the panel says so beside Publish); without it the daemon publishes no rows.
   */
  publish(id: string, remote: string, options?: { data?: boolean }): Promise<PublishResult>;
  /** `POST artifacts.unpublish`: takes it off its site (the folder stays). */
  unpublish(id: string): Promise<{ url: string; id: string; view_url: string }>;
  /**
   * `POST artifacts.data`: a Data dashboard's live data on its site: how it stands; `publish` confirms (or takes back)
   * that its data is published with it, `refresh` runs its queries on this computer now.
   */
  dataPublish(id: string, patch?: { publish?: boolean; refresh?: boolean }): Promise<DataPublishInfo>;
  /** `GET models.list`: the model sources (never a key: a literal key's last four characters at most). */
  modelsList(): Promise<ModelsListResponse>;
  /** `POST models.set`: adds or changes a key source (the key goes in this body and nowhere else), or the limits. */
  modelsSet(request: ModelsSetRequest): Promise<unknown>;
  /** `POST models.remove`: forgets a key source. */
  modelsRemove(name: string): Promise<unknown>;
  /** `GET models.catalog`: the models an agent app's command line takes (kept a day; `refresh` reads them again). */
  modelsCatalog(provider: string, refresh?: boolean): Promise<ModelsCatalogResponse>;
  /** `POST models.test`: the shortest request to a saved source or an unsaved one; its answer says how it went. */
  modelsTest(request: ModelsTestRequest): Promise<ModelsTestResult>;
  /** `GET grants.list[?id=]`: the recorded permissions, and with `id` the one that governs that artifact. */
  grantsList(id?: string): Promise<GrantsListResponse>;
  /** `POST grants.answer`: the person's answer to a `grant/ask`. */
  grantsAnswer(request: GrantsAnswerRequest): Promise<unknown>;
  /** `POST grants.revoke`: takes a permission back (or records "not this page"). */
  grantsRevoke(request: GrantsRevokeRequest): Promise<unknown>;
  /** `GET usage.summary[?id=]`: model use of every artifact that used one, or of that one. */
  usageSummary(id?: string): Promise<UsageSummaryResponse>;
  /** `GET runtime.status`: the running version, update policy and last registry check. */
  runtimeStatus(): Promise<RuntimeStatus>;
  /** `POST runtime.check`: checks the registry now and returns the updated runtime status. */
  runtimeCheck(): Promise<RuntimeStatus>;
  /** `POST runtime.update`: downloads and installs a newer runtime into the shared folder. */
  runtimeUpdate(version?: string): Promise<RuntimeUpdateResult>;
  /** `GET webshare.account[?fresh=1]`: the share service this computer shares to, and who it is signed in as there. */
  webShareAccount(fresh?: boolean): Promise<WebShareAccountView>;
  /** `POST webshare.signin`: starts signing this computer in (a code to approve); the panel opens the page itself. */
  webShareSignIn(): Promise<WebShareSignInStart>;
  /** `POST webshare.signin.wait`: waits up to `ms` for the approval; a refusal or a code that ran out is thrown. */
  webShareSignInWait(ms: number): Promise<{ status: 'done'; user: WebShareUser } | { status: 'pending' }>;
  /** `POST webshare.signin.cancel`: stops a sign-in waiting for approval. */
  webShareSignInCancel(): Promise<{ cancelled: boolean }>;
  /** `POST webshare.signout`: revokes this computer's token at the service and forgets it. */
  webShareSignOut(): Promise<{ endpoint: string; signedOut: boolean }>;
  /** `GET webshare.status?id=`: the artifact's share, its upload under way, its updates. */
  webShareStatus(id: string): Promise<WebShareStatusView>;
  /** `GET webshare.facts?id=`: what a first share would send and leave out, and whether it can go. */
  webShareFacts(id: string): Promise<WebShareFacts>;
  /** `POST webshare.start`: shares it to the web (a person's choice). */
  webShareStart(id: string, allowCopy: boolean): Promise<WebShareStatusView>;
  /** `POST webshare.update`: sends what changed now. */
  webShareUpdate(id: string): Promise<WebShareStatusView>;
  /** `POST webshare.stop`: stops sharing (the link stops working for everyone). */
  webShareStop(id: string): Promise<WebShareStatusView>;
  /** `POST webshare.settings`: updates by itself, the copy button. */
  webShareSettings(id: string, patch: { auto?: boolean; allow_copy?: boolean }): Promise<WebShareStatusView>;
  /** `POST webshare.refresh`: reads the share from the service again (stopped elsewhere, taken down…). */
  webShareRefresh(id: string): Promise<WebShareStatusView>;
  /** `GET sites`: the sites artifacts are shared to, in their fixed order (`fresh` reads each one again). */
  sites(fresh?: boolean): Promise<SitesView>;
  /** `POST sites.probe`: what the site at an address offers, before it is added. */
  siteProbe(url: string, insecureHttp?: boolean): Promise<SiteProbe>;
  /** `POST sites.add`: adds a site and starts signing in there; the panel opens the approval page itself. */
  siteAdd(url: string, name?: string, insecureHttp?: boolean): Promise<SiteSignInStart>;
  /** `POST sites.signin`: starts signing in to a site already there; the panel opens the approval page itself. */
  siteSignIn(site: string, sync?: SyncMode): Promise<SiteSignInStart>;
  /** `POST sites.add.wait`: waits up to `ms` for a sign-in started by either; a refusal or a code that ran out is thrown. */
  siteSignInWait(site: string, ms: number): Promise<SiteSignInResult>;
  /** `POST sites.add.cancel`: stops waiting (a site added just now and never signed in is taken off again). */
  siteSignInCancel(site: string): Promise<{ cancelled: boolean }>;
  /** `POST sites.signout`: forgets this computer's sign-in there (what is shared stays). */
  siteSignOut(site: string): Promise<SitesView>;
  /** `GET shares?id=`: the artifact's share on each site, and what each card needs. */
  shares(id: string): Promise<SharesView>;
  /** `GET shares.facts`: what the confirmation before a first share to a site says. */
  shareFacts(id: string, site: string, sync?: SyncMode): Promise<ShareFacts>;
  /** `POST shares.start`: shares it to a site (a person's choice). */
  shareStart(request: ShareStartRequest): Promise<SharesView>;
  /** `POST shares.update`: a new revision now (`snapshot`), a sync now (`live`). */
  shareUpdate(id: string, site: string): Promise<SharesView>;
  /** `POST shares.settings`: a share's switches, or its access, links and people where this panel changes them. */
  shareSettings(request: ShareSettingsRequest): Promise<SharesView>;
  /**
   * `POST shares.stop`: stops sharing there (a site turned off too). `keepInFolders`: an artifact in shared folders
   * loses only its own link and stays in them.
   */
  shareStop(id: string, site: string, keepInFolders?: boolean): Promise<SharesView>;
  /** `POST shares.refresh`: reads the share from its site again. */
  shareRefresh(id: string, site: string): Promise<SharesView>;
  /** The URL of the event stream. */
  readonly eventsUrl: string;
  /** `GET artifact.archive?id=`: the artifact's folder as a .zip (`HEAD` checks it can be zipped). */
  archiveUrl(id: string): string;
  /** The URL of a type's icon. */
  typeIconUrl(id: string): string;
}

/** `artifacts.data`'s answer: a dashboard's live data and its site (the daemon's `DataPublishStatus`). */
export interface DataPublishInfo {
  id: string;
  /** It has live queries (their rows would be published with it). */
  live: boolean;
  queries: string[];
  /** The person confirmed that its data is published with it. */
  publish: boolean;
  published: boolean;
  /** When the published rows were taken (ISO), or `null`. */
  at: string | null;
  lastError: string | null;
  running: boolean;
  /** Minutes between refreshes while linked (`0`: only when published or asked). */
  every: number;
}

/** Options of {@link createLibraryApi}. */
export interface LibraryApiOptions {
  /** Defaults to the global `fetch`. */
  fetch?: FetchLike;
  /** Daemon base URL; empty for the page's own origin. */
  base?: string;
}

/** Reads an answer body as JSON, or `{}` when it is not JSON. */
async function bodyOf(response: Response): Promise<Record<string, unknown>> {
  try {
    const value: unknown = await response.json();
    return value && typeof value === 'object' ? (value as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

/** How long a read (`GET`) waits for the daemon's answer. */
export const READ_TIMEOUT_MS = 15_000;

/** A Library API answer: its JSON, or an {@link ApiError} with the daemon's `{ code, message, fix }`. */
export async function answerOf<T>(response: Response): Promise<T> {
  const out = await bodyOf(response);
  if (!response.ok) {
    const code = typeof out.code === 'string' ? out.code : 'error';
    const message = typeof out.message === 'string' ? out.message : `HTTP ${response.status}`;
    const current = out.current && typeof out.current === 'object' && !Array.isArray(out.current) ? (out.current as Record<string, unknown>) : undefined;
    throw new ApiError(code, message, response.status, typeof out.fix === 'string' ? out.fix : undefined, current);
  }
  return out as T;
}

/** Creates the Library API helpers. */
export function createLibraryApi(options: LibraryApiOptions = {}): LibraryApi {
  const base = (options.base ?? '').replace(/\/$/, '');
  const doFetch: FetchLike = options.fetch ?? ((input, init) => fetch(input, init));
  const url = (route: string, query?: Record<string, string>): string =>
    `${base}/api/open-artifacts.${route}${query ? `?${new URLSearchParams(query)}` : ''}`;

  async function call<T>(route: string, request: { query?: Record<string, string>; body?: unknown; timeoutMs?: number } = {}): Promise<T> {
    const init: RequestInit =
      request.body === undefined
        ? { cache: 'no-store' }
        : { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request.body) };
    // A read that never answers (the browser's connections to the daemon all taken, a daemon stuck) fails
    // after a while instead of leaving its caller waiting forever.
    if (request.body === undefined && typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function')
      init.signal = AbortSignal.timeout(request.timeoutMs ?? READ_TIMEOUT_MS);
    let response: Response;
    try {
      response = await doFetch(url(route, request.query), init);
    } catch (error) {
      throw new ApiError('connect_failed', error instanceof Error ? error.message : String(error), 0);
    }
    return answerOf<T>(response);
  }

  /** A request whose answer is not JSON (a picture). */
  async function send(address: string, init: RequestInit): Promise<Response> {
    try {
      return await doFetch(address, init);
    } catch (error) {
      throw new ApiError('connect_failed', error instanceof Error ? error.message : String(error), 0);
    }
  }

  return {
    async artifacts() {
      const out = await call<{ artifacts?: ArtifactView[] }>(LIBRARY_ROUTES.artifacts);
      return Array.isArray(out.artifacts) ? out.artifacts : [];
    },
    artifact: (id) => call<ArtifactDetail>(LIBRARY_ROUTES.artifact, { query: { id } }),
    folders: () => call<FoldersResponse>(LIBRARY_ROUTES.folders),
    async types() {
      const out = await call<Partial<TypesResponse>>(LIBRARY_ROUTES.types);
      return { roots: Array.isArray(out.roots) ? out.roots : [], types: Array.isArray(out.types) ? out.types : [], ...(Array.isArray(out.projects) ? { projects: out.projects } : {}) };
    },
    typesNew: (request) => call<TypesNewResponse>(LIBRARY_ROUTES.typesNew, { body: request }),
    typesEnable: (id, enabled) => call<TypesSettingResponse>(enabled ? LIBRARY_ROUTES.typesEnable : LIBRARY_ROUTES.typesDisable, { body: { id } }),
    typesTrust: (dir, trusted) => call<TypesSettingResponse>(LIBRARY_ROUTES.typesTrust, { body: { dir, trusted } }),
    typesPreview: (request) => call<TypePackagePreview>(LIBRARY_ROUTES.typesPreview, { body: request }),
    typesInstall: (sha256, as) => call<{ id: string; version: string }>(LIBRARY_ROUTES.typesInstall, { body: { sha256, ...(as ? { as } : {}) } }),
    typesUninstall: (id) => call<{ id: string; removed: true }>(LIBRARY_ROUTES.typesUninstall, { body: { id } }),
    typesUpdate: (id, sha256) => call<TypePackagePreview & { id: string }>(LIBRARY_ROUTES.typesUpdate, { body: { id, ...(sha256 ? { sha256 } : {}) } }),
    typesSites: (remote) => call<unknown>(LIBRARY_ROUTES.typesSites, remote ? { query: { remote } } : {}),
    share: (id) => call<ShareView>(LIBRARY_ROUTES.share, { query: { id } }),
    setShare: (request) => call<ShareView>(LIBRARY_ROUTES.share, { body: request }),
    create: (request) => call<ArtifactView>(LIBRARY_ROUTES.create, { body: request }),
    blank: (id) => call<ArtifactView>(LIBRARY_ROUTES.blank, { body: { id } }),
    update: (request) => call<ArtifactView>(LIBRARY_ROUTES.update, { body: request }),
    duplicate: (id, name) => call<ArtifactView>(LIBRARY_ROUTES.duplicate, { body: { id, ...(name && { name }) } }),
    pickThumbnail: (id, picture) => call<ArtifactView>(LIBRARY_ROUTES.thumbnailPick, { body: { id, picture } satisfies ThumbnailPickRequest }),
    async thumbnailView(request) {
      const response = await send(url(LIBRARY_ROUTES.thumbnailView), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request) });
      if (!response.ok) return answerOf<never>(response);
      return response.blob();
    },
    remove: (id) => call<DeleteResult>(LIBRARY_ROUTES.delete, { body: { id } }),
    restore: (id) => call<ArtifactView>(LIBRARY_ROUTES.restore, { body: { id } }),
    async trashed() {
      const out = await call<{ artifacts?: ArtifactView[] }>(LIBRARY_ROUTES.artifacts, { query: { trashed: '1' } });
      return Array.isArray(out.artifacts) ? out.artifacts : [];
    },
    purge: (id) => call<{ purged: string }>('artifacts.purge', { body: { id } }),
    ask: (request) => call<AskResult>(LIBRARY_ROUTES.ask, { body: request }),
    async harnesses() {
      const out = await call<Partial<HarnessesResponse>>(LIBRARY_ROUTES.harnesses);
      return {
        harnesses: Array.isArray(out.harnesses) ? out.harnesses : [],
        adapters: Array.isArray(out.adapters) ? out.adapters : [],
        sessions: Array.isArray(out.sessions) ? out.sessions : [],
        ...(Array.isArray(out.starters) ? { starters: out.starters } : {}),
        ...(Array.isArray(out.recent) ? { recent: out.recent } : {}),
      };
    },
    assign: (id, session, move) => call<AssignArtifactResult>(LIBRARY_ROUTES.assign, { body: { id, session, ...(move ? { move: true } : {}) } }),
    start: (id, adapter, text, on) =>
      call<StartSessionResult>(LIBRARY_ROUTES.start, {
        body: { id, adapter, ...(text ? { text } : {}), ...(on?.model ? { model: on.model, ...(on.effort ? { effort: on.effort } : {}) } : {}), ...(on?.move ? { move: true } : {}) },
      }),
    async sessionModels(adapter) {
      try {
        const out = await call<Partial<SessionModelsResult>>(LIBRARY_ROUTES.sessionModels, { query: { adapter } });
        return { models: Array.isArray(out.models) ? out.models : [], ...(out.default ? { default: out.default } : {}) };
      } catch {
        return { models: [] };
      }
    },
    open: (id) => call<OpenResult>(LIBRARY_ROUTES.open, { body: { id, host: false } }),
    boot: (id, options) => call<ShellBoot>(LIBRARY_ROUTES.boot, { query: options?.fresh ? { id, fresh: '1' } : { id }, timeoutMs: BOOT_TIMEOUT_MS }),
    async remotes() {
      const out = await call<{ remotes?: RemoteInfo[]; cloud?: CloudInfo }>('remotes');
      const cloud = out.cloud && typeof out.cloud === 'object' && Array.isArray(out.cloud.pending) ? out.cloud : null;
      return { remotes: Array.isArray(out.remotes) ? out.remotes : [], cloud };
    },
    cloudSettings: (patch) => call<{ cloud: CloudInfo }>('cloud.settings', { body: patch }),
    connect: (name, host) => call<ConnectStart>('remotes.add', { body: { name, host, browse: false } }),
    connectCancel: (name) => call<{ name: string; cancelled: boolean }>('remotes.add.cancel', { body: { name } }),
    connectWait: (name, ms) => call<ConnectWait>('remotes.add.wait', { body: { name, ms } }),
    publish: (id, remote, options = {}) => call<PublishResult>('artifacts.publish', { body: { id, remote, ...(options.data ? { data: true } : {}) } }),
    unpublish: (id) => call<{ url: string; id: string; view_url: string }>('artifacts.unpublish', { body: { id } }),
    dataPublish: (id, patch = {}) => call<DataPublishInfo>('artifacts.data', { body: { id, ...patch } }),
    modelsList: () => call<ModelsListResponse>(SAMPLE_LIBRARY_ROUTES.modelsList),
    modelsSet: (request) => call<unknown>(SAMPLE_LIBRARY_ROUTES.modelsSet, { body: request }),
    modelsRemove: (name) => call<unknown>(SAMPLE_LIBRARY_ROUTES.modelsRemove, { body: { name } }),
    modelsCatalog: (provider, refresh) => call<ModelsCatalogResponse>(SAMPLE_LIBRARY_ROUTES.modelsCatalog, { query: refresh ? { provider, refresh: '1' } : { provider } }),
    modelsTest: (request) => call<ModelsTestResult>(SAMPLE_LIBRARY_ROUTES.modelsTest, { body: request }),
    grantsList: (id) => call<GrantsListResponse>(SAMPLE_LIBRARY_ROUTES.grantsList, id ? { query: { id } } : {}),
    grantsAnswer: (request) => call<unknown>(SAMPLE_LIBRARY_ROUTES.grantsAnswer, { body: request }),
    grantsRevoke: (request) => call<unknown>(SAMPLE_LIBRARY_ROUTES.grantsRevoke, { body: request }),
    usageSummary: (id) => call<UsageSummaryResponse>(SAMPLE_LIBRARY_ROUTES.usageSummary, id ? { query: { id } } : {}),
    webShareAccount: (fresh) => call<WebShareAccountView>(WEB_SHARE_ROUTES.account, fresh ? { query: { fresh: '1' } } : {}),
    webShareSignIn: () => call<WebShareSignInStart>(WEB_SHARE_ROUTES.signIn, { body: { browse: false, app: 'desktop' } }),
    webShareSignInWait: (ms) => call<{ status: 'done'; user: WebShareUser } | { status: 'pending' }>(WEB_SHARE_ROUTES.signInWait, { body: { ms } }),
    webShareSignInCancel: () => call<{ cancelled: boolean }>(WEB_SHARE_ROUTES.signInCancel, { body: {} }),
    webShareSignOut: () => call<{ endpoint: string; signedOut: boolean }>(WEB_SHARE_ROUTES.signOut, { body: {} }),
    webShareStatus: (id) => call<WebShareStatusView>(WEB_SHARE_ROUTES.status, { query: { id } }),
    webShareFacts: (id) => call<WebShareFacts>(WEB_SHARE_ROUTES.facts, { query: { id }, timeoutMs: 60_000 }),
    webShareStart: (id, allowCopy) => call<WebShareStatusView>(WEB_SHARE_ROUTES.start, { body: { id, allow_copy: allowCopy } }),
    webShareUpdate: (id) => call<WebShareStatusView>(WEB_SHARE_ROUTES.update, { body: { id } }),
    webShareStop: (id) => call<WebShareStatusView>(WEB_SHARE_ROUTES.stop, { body: { id } }),
    webShareSettings: (id, patch) => call<WebShareStatusView>(WEB_SHARE_ROUTES.settings, { body: { id, ...patch } }),
    webShareRefresh: (id) => call<WebShareStatusView>(WEB_SHARE_ROUTES.refresh, { body: { id } }),
    sites: (fresh) => call<SitesView>(SITES_ROUTES.list, fresh ? { query: { fresh: '1' } } : {}),
    siteProbe: (address, insecureHttp) => call<SiteProbe>(SITES_ROUTES.probe, { body: { url: address, ...(insecureHttp ? { insecureHttp: true } : {}) } }),
    siteAdd: (address, name, insecureHttp) =>
      call<SiteSignInStart>(SITES_ROUTES.add, { body: { url: address, browse: false, ...(name ? { name } : {}), ...(insecureHttp ? { insecureHttp: true } : {}) } }),
    siteSignIn: (site, sync) => call<SiteSignInStart>(SITES_ROUTES.signIn, { body: { site, browse: false, ...(sync ? { sync } : {}) } }),
    siteSignInWait: (site, ms) => call<SiteSignInResult>(SITES_ROUTES.addWait, { body: { site, ms } }),
    siteSignInCancel: (site) => call<{ cancelled: boolean }>(SITES_ROUTES.addCancel, { body: { site } }),
    siteSignOut: (site) => call<SitesView>(SITES_ROUTES.signOut, { body: { site } }),
    shares: (id) => call<SharesView>(SHARES_ROUTES.get, { query: { id } }),
    shareFacts: (id, site, sync) => call<ShareFacts>(SHARES_ROUTES.facts, { query: { id, site, ...(sync ? { sync } : {}) }, timeoutMs: 60_000 }),
    shareStart: (request) => call<SharesView>(SHARES_ROUTES.start, { body: request }),
    shareUpdate: (id, site) => call<SharesView>(SHARES_ROUTES.update, { body: { id, site } }),
    shareSettings: (request) => call<SharesView>(SHARES_ROUTES.settings, { body: request }),
    shareStop: (id, site, keepInFolders) => call<SharesView>(SHARES_ROUTES.stop, { body: { id, site, ...(keepInFolders ? { keepInFolders: true } : {}) } }),
    shareRefresh: (id, site) => call<SharesView>(SHARES_ROUTES.refresh, { body: { id, site } }),
    eventsUrl: url(LIBRARY_ROUTES.events),
    runtimeStatus: () => call<RuntimeStatus>(LIBRARY_ROUTES.runtimeStatus),
    runtimeCheck: () => call<RuntimeStatus>(LIBRARY_ROUTES.runtimeCheck, { body: {} }),
    runtimeUpdate: (version) => call<RuntimeUpdateResult>(LIBRARY_ROUTES.runtimeUpdate, { body: version ? { version } : {} }),
    archiveUrl: (id) => url(LIBRARY_ROUTES.archive, { id }),
    typeIconUrl: (id) => url('type.icon', { id }),
  };
}

/** The pages' API: the daemon is their own origin. */
export const api: LibraryApi = createLibraryApi();

/** The `message` of any thrown value. */
export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const EVENT_TYPES = new Set(['artifacts/changed', 'folders/changed', 'types/changed', 'harness/changed', 'wake/state', 'request/state', 'grant/ask', 'grant/answered', 'sample/used', 'mcp/ask', 'mcp/answered', 'mcp/used', 'webshare/progress', 'webshare/account']);

/** One `data:` line of `/api/open-artifacts.events` → the event, or `null` when it is not one. */
export function parseLibraryEvent(data: string): LibraryEvent | null {
  try {
    const value: unknown = JSON.parse(data);
    if (!value || typeof value !== 'object') return null;
    const type = (value as { type?: unknown }).type;
    return typeof type === 'string' && EVENT_TYPES.has(type) ? (value as LibraryEvent) : null;
  } catch {
    return null;
  }
}

/** The constructor {@link subscribeLibraryEvents} uses; tests pass a fake. */
export type EventSourceLike = new (url: string) => {
  onopen?: (() => void) | null;
  onmessage: ((event: MessageEvent<string>) => void) | null;
  close(): void;
};

/**
 * Listens to the daemon's event stream (`GET /api/open-artifacts.events`). Returns a
 * function that stops listening. The pages of this origin share one stream
 * (shared-events.ts), so they do not use up the browser's six connections to
 * the daemon; a given `EventSource`, or a browser without `BroadcastChannel`, gets a
 * stream of its own. Without `EventSource` it does nothing.
 */
export function subscribeLibraryEvents(
  onEvent: (event: LibraryEvent) => void,
  options: { url?: string; EventSource?: EventSourceLike; shared?: SharedStreamEnv | null; onOpen?: () => void } = {},
): () => void {
  const url = options.url ?? api.eventsUrl;
  const onData = (data: string): void => {
    if (!data) return options.onOpen?.();
    const event = parseLibraryEvent(data);
    if (event) onEvent(event);
  };
  const env = options.shared !== undefined ? options.shared : options.EventSource ? null : browserEnv();
  if (env) return sharedStream(url, env).listen(onData);
  const Source = options.EventSource ?? (typeof EventSource === 'undefined' ? null : (EventSource as unknown as EventSourceLike));
  if (!Source) return () => {};
  let source: InstanceType<EventSourceLike>;
  try {
    source = new Source(url);
  } catch {
    return () => {};
  }
  source.onopen = () => options.onOpen?.();
  source.onmessage = (message) => onData(message.data);
  return () => source.close();
}
