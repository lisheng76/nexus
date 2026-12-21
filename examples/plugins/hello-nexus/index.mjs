// Example third-party Nexus plugin.
// A plugin is a normal Cordis plugin: a function, class, or object with apply(ctx, config).
export default {
  name: "hello-nexus",
  inject: ["http"],
  apply(ctx, config) {
    const greeting = (config && typeof config.greeting === "string" && config.greeting) || "Hello from an external Nexus plugin!";
    ctx.http.get("/api/v1/hello-nexus", (rc) => {
      rc.sendJson(200, {
        ok: true,
        plugin: "hello-nexus",
        greeting,
        time: new Date().toISOString(),
      });
    });
  },
};
