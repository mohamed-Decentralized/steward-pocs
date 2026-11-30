import { handlers } from "@/lib/module";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request): Promise<Response> { return handlers().site(request); }
