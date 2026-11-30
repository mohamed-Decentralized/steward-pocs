import { handlers } from "@/lib/module";
export const dynamic = "force-dynamic";
export async function GET(): Promise<Response> { return handlers().steward.health(); }
