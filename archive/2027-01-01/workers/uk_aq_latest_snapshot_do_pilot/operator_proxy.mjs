// Used only by a loopback Wrangler development session with a remote Service binding.
export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (request.method === "GET" && path === "/health") return new Response("ready");
    if (request.method !== "POST" || path !== "/rebuild") return new Response(null, { status: 404 });
    return env.OWNER.fetch(new Request("https://private.invalid/internal/rebuild", {
      method: "POST",
    }));
  },
};
