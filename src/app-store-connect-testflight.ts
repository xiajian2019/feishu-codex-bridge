import { createSign } from "node:crypto";
import { readFileSync } from "node:fs";

const API_ROOT = "https://api.appstoreconnect.apple.com";

interface AppStoreConnectResource {
  type: string;
  id: string;
  attributes?: Record<string, unknown>;
  relationships?: Record<string, { data?: { type: string; id: string } }>;
}

interface AppStoreConnectResponse {
  data?: AppStoreConnectResource[];
  included?: AppStoreConnectResource[];
  links?: { next?: string | null };
  errors?: Array<{ code?: string; title?: string; detail?: string }>;
}

export class TestflightComplianceError extends Error {
  constructor(buildNumber: number, state: "MISSING_EXPORT_COMPLIANCE" | "IN_EXPORT_COMPLIANCE_REVIEW") {
    super(state === "MISSING_EXPORT_COMPLIANCE"
      ? `构建 ${buildNumber} 缺少出口合规信息，请在 App Store Connect 的 TestFlight 中确认加密声明，无需重新上传。`
      : `构建 ${buildNumber} 的出口合规信息正在审核，审核后可继续核对群组。`);
  }
}

export function testflightGroupName(): string {
  return process.env.FEISHU_CODEX_BRIDGE_IOS_TESTFLIGHT_BETA_GROUP_NAME?.trim() || "测试";
}

export interface AppStoreConnectTestflightClientOptions {
  keyPath: string;
  keyId: string;
  issuerId: string;
  fetcher?: typeof fetch;
  apiRoot?: string;
  tokenProvider?: () => string;
  pollIntervalMs?: number;
  maxAttempts?: number;
}

export interface AttachedBetaGroup {
  appId: string;
  buildId: string;
  betaGroupId: string;
  betaGroupName: string;
}

function base64Url(value: string | Uint8Array): string {
  return Buffer.from(value).toString("base64url");
}

function createApiToken(options: Pick<AppStoreConnectTestflightClientOptions, "keyPath" | "keyId" | "issuerId">): string {
  const now = Math.floor(Date.now() / 1_000);
  const header = base64Url(JSON.stringify({ alg: "ES256", kid: options.keyId, typ: "JWT" }));
  const payload = base64Url(JSON.stringify({
    iss: options.issuerId,
    iat: now - 30,
    exp: now + 15 * 60,
    aud: "appstoreconnect-v1",
  }));
  const unsigned = `${header}.${payload}`;
  const signer = createSign("SHA256");
  signer.update(unsigned);
  signer.end();
  const signature = signer.sign({ key: readFileSync(options.keyPath), dsaEncoding: "ieee-p1363" });
  return `${unsigned}.${base64Url(signature)}`;
}

function errorMessage(payload: AppStoreConnectResponse, status: number): string {
  const details = payload.errors?.map((error) => error.detail || error.title || error.code).filter(Boolean).join("；");
  return `App Store Connect API 请求失败（${status}）${details ? `：${details}` : "。"}`;
}

function resourceAttribute(resource: AppStoreConnectResource, key: string): unknown {
  return resource.attributes?.[key];
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export class AppStoreConnectTestflightClient {
  private readonly fetcher: typeof fetch;
  private readonly apiRoot: string;
  private readonly tokenProvider: () => string;
  private readonly pollIntervalMs: number;
  private readonly maxAttempts: number;

  public constructor(options: AppStoreConnectTestflightClientOptions) {
    this.fetcher = options.fetcher ?? fetch;
    this.apiRoot = (options.apiRoot ?? API_ROOT).replace(/\/$/, "");
    this.tokenProvider = options.tokenProvider ?? (() => createApiToken(options));
    this.pollIntervalMs = options.pollIntervalMs ?? 15_000;
    this.maxAttempts = options.maxAttempts ?? 40;
  }

  private async request<T extends AppStoreConnectResponse>(path: string, init: RequestInit = {}): Promise<T> {
    const response = await this.fetcher(`${this.apiRoot}${path}`, {
      ...init,
      signal: init.signal ?? AbortSignal.timeout(30_000),
      redirect: "error",
      headers: {
        Accept: "application/json",
        ...(init.body ? { "Content-Type": "application/json" } : {}),
        ...(init.headers ?? {}),
        Authorization: `Bearer ${this.tokenProvider()}`,
      },
    });
    const text = await response.text();
    let payload: T;
    try {
      payload = (text ? JSON.parse(text) : {}) as T;
    } catch {
      payload = {} as T;
    }
    if (!response.ok) throw new Error(errorMessage(payload, response.status));
    return payload;
  }

  private async findAppId(bundleId: string): Promise<string> {
    const query = new URLSearchParams({ "filter[bundleId]": bundleId, limit: "200" });
    const result = await this.request<{ data?: AppStoreConnectResource[] }>(`/v1/apps?${query}`);
    const app = result.data?.find(item => item.type === "apps" && resourceAttribute(item, "bundleId") === bundleId);
    if (!app) throw new Error(`App Store Connect 中找不到 Bundle ID 为 ${bundleId} 的 App。`);
    return app.id;
  }

  private async findInternalGroup(appId: string, bundleId: string, groupName: string): Promise<AppStoreConnectResource> {
    const query = new URLSearchParams({
      "filter[app]": appId,
      "filter[isInternalGroup]": "true",
      limit: "200",
    });
    const result = await this.request<{ data?: AppStoreConnectResource[] }>(`/v1/betaGroups?${query}`);
    const group = result.data?.find((item) => item.type === "betaGroups" && resourceAttribute(item, "name") === groupName
      && resourceAttribute(item, "isInternalGroup") === true);
    if (!group) throw new Error(`App Store Connect 中找不到 Bundle ID 为 ${bundleId} 的内部测试群组“${groupName}”。`);
    return group;
  }

  private async findBuild(appId: string, buildNumber: number, marketingVersion?: string) {
    // Only the global builds collection supports filtering on the build number.
    // A version train or platform can reuse a number. Never pick a different one.
    const query = new URLSearchParams({
      "filter[app]": appId,
      "filter[version]": String(buildNumber),
      "filter[preReleaseVersion.platform]": "IOS",
      include: "preReleaseVersion,buildBetaDetail",
      limit: "200",
    });
    const result = await this.request<AppStoreConnectResponse>(`/v1/builds?${query}`);
    const related = (build: AppStoreConnectResource, name: string) => {
      const link = build.relationships?.[name]?.data;
      return link && result.included?.find(item => item.type === link.type && item.id === link.id)?.attributes;
    };
    const matches = result.data?.filter(build => {
      const release = related(build, "preReleaseVersion");
      return build.type === "builds" && build.attributes?.version === String(buildNumber)
        && release?.platform === "IOS" && (!marketingVersion || release.version === marketingVersion);
    }) ?? [];
    if (matches.length > 1 || result.links?.next) throw new Error(`无法唯一确定 iOS 构建 ${buildNumber}，请核对版本号。`);
    const build = matches[0];
    return build ? { build, internalState: related(build, "buildBetaDetail")?.internalBuildState } : null;
  }

  private async groupHasBuild(groupId: string, buildId: string): Promise<boolean> {
    // The inverse /builds/{id}/relationships/betaGroups endpoint is write-only.
    const path = `/v1/betaGroups/${encodeURIComponent(groupId)}/builds`;
    const query = new URLSearchParams({ limit: "200", "fields[builds]": "version" });
    const seen = new Set<string>();
    for (;;) {
      const page = await this.request<AppStoreConnectResponse>(`${path}?${query}`);
      if (!Array.isArray(page.data)) throw new Error("无法读取测试群组的构建列表。");
      if (page.data.some(item => item.type === "builds" && item.id === buildId)) return true;
      if (!page.links?.next) return false;
      const next = new URL(page.links.next, this.apiRoot);
      const cursor = next.searchParams.get("cursor");
      if (!cursor || seen.has(cursor)) throw new Error("测试群组构建列表的分页信息无效。");
      seen.add(cursor);
      query.set("cursor", cursor);
    }
  }

  public async attachBuildToInternalGroup(
    bundleId: string, buildNumber: number, groupName: string, marketingVersion?: string,
  ): Promise<AttachedBetaGroup> {
    const appId = await this.findAppId(bundleId);
    const group = await this.findInternalGroup(appId, bundleId, groupName);
    const automatic = group.attributes?.hasAccessToAllBuilds === true;
    let selectedId: string | undefined;
    let submitted = false;
    let waiting = "Apple 处理";
    for (let attempt = 0; attempt < this.maxAttempts; attempt++) {
      if (attempt) await delay(this.pollIntervalMs);
      const match = await this.findBuild(appId, buildNumber, marketingVersion);
      if (!match) continue;
      const { build, internalState } = match;
      if (selectedId && build.id !== selectedId) throw new Error("构建标识已变化，请重新核对版本。");
      selectedId = build.id;
      const processing = build.attributes?.processingState;
      if (build.attributes?.expired || internalState === "EXPIRED") throw new Error(`构建 ${buildNumber} 已过期。`);
      if (processing === "FAILED" || processing === "INVALID" || internalState === "PROCESSING_EXCEPTION") {
        throw new Error(`构建 ${buildNumber} 在 Apple 处理失败（${processing === "VALID" ? internalState : processing}）。`);
      }
      if (processing !== "VALID" || !internalState || internalState === "PROCESSING") continue;
      if (internalState === "MISSING_EXPORT_COMPLIANCE" || internalState === "IN_EXPORT_COMPLIANCE_REVIEW") {
        throw new TestflightComplianceError(buildNumber, internalState);
      }
      if (internalState !== "READY_FOR_BETA_TESTING" && internalState !== "IN_BETA_TESTING") {
        throw new Error(`构建 ${buildNumber} 当前无法内测（${internalState}）。`);
      }
      const result = { appId, buildId: build.id, betaGroupId: group.id, betaGroupName: groupName };
      if (await this.groupHasBuild(group.id, build.id)) return result;
      waiting = `内部群组“${groupName}”${automatic ? "自动分发" : "关联确认"}`;
      if (automatic || submitted) continue;
      try {
        await this.request(`/v1/builds/${encodeURIComponent(build.id)}/relationships/betaGroups`, {
          method: "POST",
          body: JSON.stringify({ data: [{ type: "betaGroups", id: group.id }] }),
        });
        submitted = true;
      } catch (error) {
        // A concurrent association or a lost response can leave the build linked.
        if (await this.groupHasBuild(group.id, build.id)) return result;
        throw error;
      }
      if (await this.groupHasBuild(group.id, build.id)) return result;
    }
    throw new Error(`构建 ${buildNumber} 正在等待${waiting}，请稍后核对，无需重新上传。`);
  }
}
