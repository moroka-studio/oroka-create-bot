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
      new Response(body, { status, headers: { ...corsHeaders, ...extra } });

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: corsHeaders });
    if (request.method === "GET" && url.pathname === "/") return respond("MOROKA CREATE BOT SERVER ONLINE");

    if (request.method === "POST" && url.pathname === "/publish") {
      if (!env.PUBLISH_SECRET || !env.BOTS) return respond("Publishing is not configured", 503);
      if (request.headers.get("Authorization") !== `Bearer ${env.PUBLISH_SECRET}`) return respond("Unauthorized", 401);
      let data;
      try { data = await request.json(); } catch { return respond("Invalid JSON", 400); }
      const groupId = Number(data.groupId);
      const scenario = data.scenario;
      if (!Number.isSafeInteger(groupId) || groupId <= 0 || !scenario || typeof scenario !== "object" || Array.isArray(scenario)) {
        return respond("Invalid scenario data", 400);
      }
      const content = JSON.stringify(scenario);
      if (content.length > 100000) return respond("Scenario is too large", 413);
      try {
        await env.BOTS.put(`scenario:${groupId}`, content);
        return respond(JSON.stringify({ success: true, groupId }), 200, { "Content-Type": "application/json" });
      } catch (error) {
        console.error("KV save error:", String(error));
        return respond("Storage error", 500);
      }
    }

    if (request.method !== "POST" || url.pathname !== "/vk") return respond("Not found", 404);
    let event;
    try { event = await request.json(); } catch { return respond("Invalid JSON", 400); }
    if (event.type === "confirmation") return new Response(env.VK_CONFIRMATION || "", { headers: corsHeaders });
    if (!env.VK_SECRET || event.secret !== env.VK_SECRET) {
      console.error("Invalid VK secret");
      return respond("Forbidden", 403);
    }

    if (!env.BOTS || !env.VK_ACCESS_TOKEN) {
      console.error("BOTS binding or VK_ACCESS_TOKEN is missing");
      return respond("ok");
    }

    const vk = async (method, values) => {
      const params = new URLSearchParams({ ...values, access_token: env.VK_ACCESS_TOKEN, v: "5.199" });
      const response = await fetch(`https://api.vk.com/method/${method}`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: params.toString()
      });
      const result = await response.json();
      if (result.error) throw new Error(`VK API ${result.error.error_code}: ${result.error.error_msg}`);
      return result.response;
    };

    const send = async (peerId, message, keyboard) => {
      const values = {
        peer_id: String(peerId),
        random_id: String(crypto.getRandomValues(new Uint32Array(1))[0]),
        message: String(message || " ")
      };
      if (keyboard) values.keyboard = JSON.stringify(keyboard);
      await vk("messages.send", values);
    };

    const keyFor = (groupId, userId) => `state:${groupId}:${userId}`;
    const loadState = async (groupId, userId) => {
      const raw = await env.BOTS.get(keyFor(groupId, userId));
      if (!raw) return { pageId: null, index: null, vars: {}, waiting: null };
      try { return JSON.parse(raw); } catch { return { pageId: null, index: null, vars: {}, waiting: null }; }
    };
    const saveState = async (groupId, userId, state) =>
      env.BOTS.put(keyFor(groupId, userId), JSON.stringify(state), { expirationTtl: 60 * 60 * 24 * 30 });
    const clearState = async (groupId, userId) => env.BOTS.delete(keyFor(groupId, userId));

    const pagesOf = scenario => Array.isArray(scenario.pages) && scenario.pages.length
      ? scenario.pages
      : [{ id: "page-main", name: "Главная", blocks: Array.isArray(scenario.blocks) ? scenario.blocks : [] }];
    const pageById = (scenario, id) => pagesOf(scenario).find(page => page.id === id) || pagesOf(scenario)[0];
    const pageStart = page => {
      const blocks = Array.isArray(page?.blocks) ? page.blocks : [];
      const startIndex = blocks.findIndex(block => block.type === "start");
      const start = startIndex >= 0 ? blocks[startIndex] : null;
      const next = start?.next;
      return next === "" || next == null ? null : Number(next);
    };
    const makeKeyboard = buttons => ({
      one_time: false,
      inline: false,
      buttons: buttons.map(row => row.map(button => button))
    });
    const textButton = (label, payload, color = "primary") => ({
      action: { type: "text", label: String(label || "Продолжить").slice(0, 40), payload: JSON.stringify(payload) },
      color: ["primary", "positive", "negative", "secondary"].includes(color) ? color : "primary"
    });
    const parseGroupId = value => {
      const raw = String(value || "").trim();
      const match = raw.match(/(?:club|public)(\d+)/i) || raw.match(/^(\d+)$/);
      return match ? Number(match[1]) : 0;
    };

    const runFrom = async (scenario, groupId, userId, peerId, state, pageId, index) => {
      let currentPageId = pageId || pageById(scenario, state.pageId)?.id;
      let currentIndex = index;
      let steps = 0;
      state.vars = state.vars || {};
      while (steps++ < 35) {
        const page = pageById(scenario, currentPageId);
        if (!page) { await send(peerId, "Страница сценария не найдена."); await clearState(groupId, userId); return; }
        currentPageId = page.id;
        const blocks = Array.isArray(page.blocks) ? page.blocks : [];
        const block = blocks[Number(currentIndex)];
        if (!block) {
          state.pageId = currentPageId; state.index = null; state.waiting = null;
          await saveState(groupId, userId, state);
          await send(peerId, "Сценарий завершён.");
          return;
        }

        const nextIndex = block.next === "" || block.next == null ? null : Number(block.next);
        state.pageId = currentPageId;
        state.index = Number(currentIndex);

        if (block.type === "start") {
          if (block.prestartMessage) await send(peerId, block.prestartMessage);
          currentIndex = nextIndex;
          continue;
        }
        if (block.type === "message") {
          await send(peerId, block.text || "");
          currentIndex = nextIndex;
          continue;
        }
        if (block.type === "question") {
          state.waiting = { type: "question", next: nextIndex, variable: "last_answer" };
          await saveState(groupId, userId, state);
          await send(peerId, block.text || "Напишите ответ:");
          return;
        }
        if (block.type === "variable") {
          const variables = Array.isArray(block.variables) ? block.variables : [{ name: block.varName, value: block.varValue }];
          for (const item of variables) {
            const name = String(item?.name || "").trim();
            if (name) state.vars[name] = String(item.value ?? "");
          }
          currentIndex = nextIndex;
          continue;
        }
        if (block.type === "condition") {
          const left = state.vars[String(block.conditionVar || "")] ?? "";
          const right = String(block.conditionValue ?? "");
          const a = String(left), b = right;
          let yes = false;
          switch (block.conditionOperator || "==") {
            case "!=": yes = a !== b; break;
            case "contains": yes = a.toLowerCase().includes(b.toLowerCase()); break;
            case ">": yes = Number(a) > Number(b); break;
            case "<": yes = Number(a) < Number(b); break;
            case ">=": yes = Number(a) >= Number(b); break;
            case "<=": yes = Number(a) <= Number(b); break;
            default: yes = a === b;
          }
          currentIndex = (yes ? block.yesNext : block.noNext);
          if (currentIndex === "" || currentIndex == null) currentIndex = null;
          continue;
        }
        if (block.type === "delay") {
          const seconds = Math.max(1, Math.min(60, Number(block.seconds) || 1));
          await new Promise(resolve => setTimeout(resolve, seconds * 1000));
          currentIndex = nextIndex;
          continue;
        }
        if (block.type === "subscription") {
          const communityId = parseGroupId(block.community);
          let subscribed = false;
          if (communityId) {
            try {
              subscribed = Number(await vk("groups.isMember", { group_id: String(communityId), user_id: String(userId) })) === 1;
            } catch (error) { console.error("Subscription check error:", String(error)); }
          }
          const branch = subscribed ? block.yesNext : block.noNext;
          if (subscribed && block.yesText) await send(peerId, block.yesText);
          if (!subscribed && block.noText) await send(peerId, block.noText);
          currentIndex = branch === "" || branch == null ? null : Number(branch);
          continue;
        }
        if (block.type === "pageLink") {
          const target = pagesOf(scenario).find(item => item.id === block.targetPageId);
          if (!target) { await send(peerId, "Целевая страница не найдена."); return; }
          currentPageId = target.id;
          currentIndex = pageStart(target);
          continue;
        }
        if (block.type === "link") {
          const url = String(block.url || "");
          const label = block.linkTitle || "Открыть ссылку";
          if (/^https:\/\//i.test(url)) {
            await send(peerId, label, makeKeyboard([[{ action: { type: "open_link", link: url, label: String(label).slice(0, 40) } }]]));
          } else if (label) await send(peerId, label);
          currentIndex = nextIndex;
          continue;
        }
        if (block.type === "button") {
          const buttons = Array.isArray(block.buttons) ? block.buttons : [];
          if (!buttons.length) { await send(peerId, "В блоке кнопок пока нет кнопок."); currentIndex = nextIndex; continue; }
          const keyboardRows = [];
          for (let i = 0; i < buttons.length; i += 2) {
            keyboardRows.push(buttons.slice(i, i + 2).map((item, buttonIndex) => {
              const payload = { moroka: "button", pageId: currentPageId, blockIndex: Number(currentIndex), buttonIndex };
              if (item.kind === "link" && /^https:\/\//i.test(item.action || "")) {
                return { action: { type: "open_link", link: item.action, label: String(item.title || "Открыть").slice(0, 40) } };
              }
              return textButton(item.title || "Выбрать", payload, item.color);
            }));
          }
          state.waiting = { type: "button", pageId: currentPageId, blockIndex: Number(currentIndex), next: nextIndex };
          await saveState(groupId, userId, state);
          await send(peerId, block.desc || "Выберите вариант:", makeKeyboard(keyboardRows));
          return;
        }
        await send(peerId, "Неизвестный тип блока: " + String(block.type));
        currentIndex = nextIndex;
      }
      console.error("Scenario step limit reached", groupId, userId);
      await send(peerId, "Сценарий остановлен: слишком много последовательных блоков.");
      await clearState(groupId, userId);
    };

    const eventObject = event.object || {};
    const isMessageEvent = event.type === "message_event";
    const message = isMessageEvent ? null : (eventObject.message || eventObject);
    const peerId = isMessageEvent ? eventObject.peer_id : message?.peer_id;
    const userId = isMessageEvent ? eventObject.user_id : message?.from_id;
    const groupId = Number(event.group_id || 0);
    if (!peerId || !userId || userId < 0 || !groupId) return respond("ok");

    try {
      const rawScenario = await env.BOTS.get(`scenario:${groupId}`);
      if (!rawScenario) return respond("ok");
      const scenario = JSON.parse(rawScenario);
      const pages = pagesOf(scenario);
      const state = await loadState(groupId, userId);

      if (isMessageEvent) {
        let payload = eventObject.payload;
        if (typeof payload === "string") { try { payload = JSON.parse(payload); } catch { payload = {}; } }
        if (payload?.moroka === "button") {
          const page = pageById(scenario, payload.pageId);
          const block = page?.blocks?.[Number(payload.blockIndex)];
          const button = block?.buttons?.[Number(payload.buttonIndex)];
          if (button) {
            state.waiting = null;
            await runFrom(scenario, groupId, userId, peerId, state, page.id,
              button.next === "" || button.next == null ? null : Number(button.next));
          }
        } else if (payload?.moroka === "start") {
          const page = pages[0];
          await runFrom(scenario, groupId, userId, peerId, state, page.id, pageStart(page));
        }
        return respond("ok");
      }

      const textMessage = String(message?.text || "").trim();
      if (state.waiting?.type === "question") {
        state.vars.last_answer = textMessage;
        const next = state.waiting.next;
        const pageId = state.pageId;
        state.waiting = null;
        await runFrom(scenario, groupId, userId, peerId, state, pageId, next);
        return respond("ok");
      }
      if (state.waiting?.type === "button") {
        await send(peerId, "Используйте кнопку из предыдущего сообщения.");
        return respond("ok");
      }

      if (state.pageId && state.index != null) {
        await send(peerId, scenario.fallback || "Чтобы продолжить, используйте кнопки предыдущего сообщения или отправьте «Начать».");
        return respond("ok");
      }

      const firstPage = pages[0];
      const startIndex = firstPage.blocks?.findIndex(block => block.type === "start") ?? -1;
      const startBlock = startIndex >= 0 ? firstPage.blocks[startIndex] : null;
      if (startBlock?.prestartMessage) {
        const keyboard = makeKeyboard([[textButton("Запустить", { moroka: "start" }, "primary")]]);
        await send(peerId, startBlock.prestartMessage, keyboard);
        await saveState(groupId, userId, { pageId: firstPage.id, index: startIndex, vars: {}, waiting: { type: "start" } });
      } else {
        await runFrom(scenario, groupId, userId, peerId, { pageId: firstPage.id, vars: {}, waiting: null }, firstPage.id, startIndex >= 0 ? startBlock.next : 0);
      }
    } catch (error) {
      console.error("Scenario execution error:", String(error));
      try { await send(peerId, "Произошла ошибка при выполнении сценария. Попробуйте позже."); } catch (sendError) { console.error("Error notification failed:", String(sendError)); }
    }
    return respond("ok");
  }
};
