import { handlers } from "../../../lib/module";

export async function GET(request: Request, context: { params: Promise<{ recordRef: string }> }) {
  const { recordRef } = await context.params;
  return handlers().record(request, recordRef);
}
