import {
  ClientCredentials,
  CoreClient,
  EventReceiver,
  SigningKey,
  stewardHandlers,
  type SignedPage,
} from "@pente-ai-inc/module-sdk";
import { optionalEnv, requireEnv } from "../../shared/config.ts";
import { handlePortalEvent, renderClientPortalFragment, type PortalCoreLike } from "./portal.ts";
import { ClientPortalStore } from "./store.ts";

function createModule() {
  const slug = optionalEnv("STEWARD_MODULE_SLUG") || "client-portal-poc";
  const steward = optionalEnv("STEWARD_CORE_URL") || "https://sandbox.runsteward.ai";
  const secret = requireEnv("STEWARD_MODULE_SECRET");
  const signingKey = SigningKey.fromBase64(requireEnv("STEWARD_SIGNING_KEY"));
  const core = new CoreClient(steward, new ClientCredentials(steward, slug, secret));
  const store = new ClientPortalStore();

  const portalCore: PortalCoreLike = {
    clientShares: (b) => core.clientShares(b),
    projects: (b) => core.projects(b),
    firstNames: (b, project, people, viewer) =>
      core.firstNames(b, project, people, viewer as Parameters<typeof core.firstNames>[3]),
    deletionReceipt: (b, eventId, body) => core.deletionReceipt(b, eventId, body),
  };

  const receiver = new EventReceiver(signingKey);

  return stewardHandlers(receiver, {
    onEvent: async (env) => {
      await handlePortalEvent(portalCore, store, {
        id: env.id,
        type: env.type,
        business: env.business,
        data: (env.data ?? {}) as Record<string, unknown>,
      });
    },
    renderPage: async (page: SignedPage) => {
      const clientId =
        typeof (page as { client?: unknown }).client === "string"
          ? (page as { client?: string }).client
          : undefined;
      return renderClientPortalFragment(portalCore, store, {
        business: page.business,
        pagePath: page.path || "/client",
        viewerClientId: clientId,
        viewer: page.viewer,
      });
    },
  });
}

let instance: ReturnType<typeof createModule> | null = null;
export function handlers() {
  if (!instance) instance = createModule();
  return instance;
}
