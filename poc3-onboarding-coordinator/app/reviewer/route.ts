import { handlers } from "../../lib/module";

export async function POST(request: Request) {
  return handlers().selectReviewer(request);
}
