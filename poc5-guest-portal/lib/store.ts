import { join } from "node:path";
import type { BusinessLifecycleMeta } from "../../shared/lifecycle.ts";
import { AtomicJsonStore, makeActivity } from "../../shared/store.ts";
type ActivityItem = ReturnType<typeof makeActivity>;

export interface PortalMilestone {
  requestId: string;
  onboardingId: string;
  projectId?: string;
  state: string;
  updatedAt: string;
  packageLabel?: string;
}

export interface PortalDocLink {
  recordId: string;
  title: string;
  projectId?: string;
  filedAt: string;
  sha256?: string;
  filedBy?: string;
}

export interface PortalChecklistItem {
  id: string;
  label: string;
  completed: boolean;
  updatedAt?: string;
}

const DEFAULT_CHECKLIST: PortalChecklistItem[] = [
  { id: "chk_msa", label: "Contractor MSA / Offer Terms Confirmed", completed: false },
  { id: "chk_sec", label: "Security & Acceptable Use Briefing", completed: false },
  { id: "chk_scope", label: "Project Access Scope & Permissions Verified", completed: false },
  { id: "chk_kit", label: "IT Hardware Package Confirmed", completed: false },
  { id: "chk_poc", label: "Day-1 Point of Contact Introduced", completed: false },
  { id: "chk_docs", label: "Compliance & Custody Records Reviewed", completed: false },
];

interface RawPortalData extends Record<string, unknown> {
  milestones: Record<string, PortalMilestone[]>;
  docs: Record<string, PortalDocLink[]>;
  checklists: Record<string, PortalChecklistItem[]>;
  activity: Record<string, ActivityItem[]>;
  meta: Record<string, BusinessLifecycleMeta>;
}

/**
 * Serialized persistence for POC 5 client-portal milestones, compliance docs,
 * interactive readiness checklists, activity feed, and lifecycle state.
 */
export class ClientPortalStore {
  readonly #store: AtomicJsonStore<RawPortalData>;

  constructor(storePath = join(process.cwd(), ".poc-data", "client-portal.json")) {
    this.#store = new AtomicJsonStore<RawPortalData>(storePath, () => ({
      milestones: {},
      docs: {},
      checklists: {},
      activity: {},
      meta: {},
    }));
  }

  async listMilestones(business: string): Promise<PortalMilestone[]> {
    const data = await this.#store.read();
    return data.milestones?.[business] ?? [];
  }

  async upsertMilestone(business: string, milestone: PortalMilestone): Promise<void> {
    await this.#store.update((data) => {
      const list = [...(data.milestones?.[business] ?? [])];
      const idx = list.findIndex((m) => m.requestId === milestone.requestId);
      if (idx >= 0) list[idx] = { ...list[idx], ...milestone };
      else list.unshift(milestone);
      data.milestones = { ...(data.milestones ?? {}), [business]: list };
      this.#pushActivity(data, business, `Milestone ${milestone.requestId} -> ${milestone.state}`, "info");
    });
  }

  async listDocs(business: string): Promise<PortalDocLink[]> {
    const data = await this.#store.read();
    return data.docs?.[business] ?? [];
  }

  async addDocLink(business: string, doc: PortalDocLink): Promise<void> {
    await this.#store.update((data) => {
      const list = [...(data.docs?.[business] ?? [])];
      if (!list.some((d) => d.recordId === doc.recordId)) {
        list.unshift(doc);
        this.#pushActivity(data, business, `Filed compliance record: ${doc.title}`, "success");
      }
      data.docs = { ...(data.docs ?? {}), [business]: list };
    });
  }

  async getChecklist(business: string): Promise<PortalChecklistItem[]> {
    const data = await this.#store.read();
    return data.checklists?.[business]?.length
      ? data.checklists[business]
      : DEFAULT_CHECKLIST.map((item) => ({ ...item }));
  }

  async toggleChecklistItem(business: string, itemId: string): Promise<PortalChecklistItem[]> {
    return this.#store.update((data) => {
      const current = data.checklists?.[business]?.length
        ? data.checklists[business].map((i) => ({ ...i }))
        : DEFAULT_CHECKLIST.map((i) => ({ ...i }));
      const target = current.find((i) => i.id === itemId);
      if (target) {
        target.completed = !target.completed;
        target.updatedAt = new Date().toISOString();
        this.#pushActivity(
          data,
          business,
          `${target.completed ? "Completed" : "Reopened"} checklist item: ${target.label}`,
          target.completed ? "success" : "info",
        );
      }
      data.checklists = { ...(data.checklists ?? {}), [business]: current };
      return current;
    });
  }

  async listActivity(business: string): Promise<ActivityItem[]> {
    const data = await this.#store.read();
    return data.activity?.[business] ?? [];
  }

  async getMeta(business: string): Promise<BusinessLifecycleMeta> {
    const data = await this.#store.read();
    return data.meta?.[business] ?? { lastSeq: 0, readOnly: false };
  }

  async patchMeta(business: string, patch: Partial<BusinessLifecycleMeta>): Promise<BusinessLifecycleMeta> {
    return this.#store.update((data) => {
      const prev = data.meta?.[business] ?? { lastSeq: 0, readOnly: false };
      const next: BusinessLifecycleMeta = { ...prev, ...patch };
      data.meta = { ...(data.meta ?? {}), [business]: next };
      if (patch.readOnly !== undefined) {
        this.#pushActivity(
          data,
          business,
          patch.readOnly ? "Legal Hold activated (read-only)" : "Legal Hold lifted",
          patch.readOnly ? "warning" : "info",
        );
      }
      return next;
    });
  }

  async deleteBusiness(business: string): Promise<number> {
    return this.#store.update((data) => {
      const count = (data.milestones?.[business]?.length ?? 0) + (data.docs?.[business]?.length ?? 0);
      if (data.milestones) delete data.milestones[business];
      if (data.docs) delete data.docs[business];
      if (data.checklists) delete data.checklists[business];
      if (data.activity) delete data.activity[business];
      if (data.meta) delete data.meta[business];
      return count;
    });
  }

  #pushActivity(data: RawPortalData, business: string, label: string, tone: ActivityItem["tone"]): void {
    const list = [...(data.activity?.[business] ?? [])];
    list.push(makeActivity(label, tone));
    data.activity = { ...(data.activity ?? {}), [business]: list.slice(-20) };
  }
}
