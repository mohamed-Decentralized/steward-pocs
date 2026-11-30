import { fileURLToPath } from "node:url";

const sdkRoot = fileURLToPath(new URL("../..", import.meta.url));

export default {
  reactStrictMode: true,
  poweredByHeader: false,
  turbopack: { root: sdkRoot },
  outputFileTracingRoot: sdkRoot,
};
