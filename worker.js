export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const corsHeaders = {
      "Access-Control-Allow-Origin": "https://moroka-studio.github.io",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization",
      "Access-Control-Max-Age": "86400"
    };

    const respond = (body, status = 200, extra = {}) =>
      new Response(body, {
        status,
        headers: { ...corsHeaders, ...extra }
      });

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    if (request.method === "GET" && url.pathname === "/") {
      return respond("MOROKA CREATE BOT SERVER ONLINE");
    }

    if (request.method === "POST" && url.pathname === "/publish") {
      if (!env.PUBLISH_SECRET || !env.BOTS) {
        return respond("Publishing is not configured", 503);
      }

      if (request.headers.get("Authorization") !== `Bearer ${env.PUBLISH_SECRET}`) {
        return respond("Unauthorized", 401);
      }

      let data;
      try {
        data = await request.json();
      } catch {
        return respond("Invalid JSON", 400);
      }

      const groupId = Number(data.groupId);
      const scenario = data.scenario;
      if (!Number.isSafeInteger(groupId) || groupId <= 0 ||
          !scenario || typeof scenario !== "object" || Array.isArray(scenario)) {
        return respond("Invalid scenario data", 400);
      }

      const content = JSON.stringify(scenario);
      if (content.length > 100000) return respond("Scenario is too large", 413);

      try {
        await env.BOTS.put(`scenario:${groupId}`, content);
        return respond(JSON.stringify({ success: true, groupId }), 200, {
          "Content-Type": "application/json"
        });
      } catch (error) {
        console.error("KV save error:", String(error));
        return respond("Storage error", 500);
      }
    }

    if (request.method !== "POST" || url.pathname !== "/vk") {
      return respond("Not found", 404);
    }

    let event;
    try {
      event = await request.json();
    } catch {
      return respond("Invalid JSON", 400);
    }

    if (event.type === "confirmation") {
      return new Response(env.VK_CONFIRMATION || "", { headers: corsHeaders });
    }

    if (!env.VK_SECRET || event.secret !== env.VK_SECRET) {
      console.error("Invalid VK secret");
      return respond("Forbidden", 403);
    }

    if (event.type === "message_new") {
      const message = event.object?.message;
      if (!message) return respond("ok");

      const peerId = message.peer_id;
      const fromId = message.from_id;
      const groupId = event.group_id;
      if (!peerId || !fromId || fromId < 0) return respond("ok");

      if (!env.VK_ACCESS_TOKEN) {
        console.error("VK_ACCESS_TOKEN is missing");
        return respond("ok");
      }

      const params = new URLSearchParams({
        access_token: env.VK_ACCESS_TOKEN,
        v: "5.199",
        peer_id: String(peerId),
        random_id: String(crypto.getRandomValues(new Uint32Array(1))[0]),
        message: "MOROKA CREATE BOT на связи!"
      });

      try {
        const response = await fetch("https://api.vk.com/method/messages.send", {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: params.toString()
        });
        const result = await response.json();
        if (result.error) console.error("VK API error:", JSON.stringify(result.error));
        else console.log("VK message sent successfully");
      } catch (error) {
        console.error("Send error:", String(error));
      }
    }

    return respond("ok");
  }
};
