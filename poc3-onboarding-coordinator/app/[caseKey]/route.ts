import { handlers } from "@/lib/module";

export const dynamic = "force-dynamic";

export async function GET(request: Request, context: { params: Promise<{ caseKey: string }> }): Promise<Response> {
  const { caseKey } = await context.params;
  return handlers().openCaseKey(request, caseKey);
}
