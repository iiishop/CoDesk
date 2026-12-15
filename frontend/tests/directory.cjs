const assert = require("node:assert/strict");
const { withDockPage } = require("./canvas-dock.cjs");

withDockPage(async (page, completed) => {
  const button = (name) => page.getByRole("button", { name, exact: true });
  const rail = page.locator(".cd-org-rail");
  const shot = async (name) => {
    if (process.env.SHOTS)
      await page.screenshot({ path: process.env.SHOTS + "/" + name + ".png" });
  };
  async function checkLoop(panel) {
    assert.ok(
      await panel.evaluate((el) => {
        const stops = [
          ...el.querySelectorAll(
            "button:enabled, input:enabled, select:enabled, a[href], [tabindex]",
          ),
        ].filter((node) => node.tabIndex >= 0 && node.getClientRects().length);
        const first = stops[0],
          last = stops.at(-1);
        first.focus();
        // WebKitGTK reports Shift+Tab with an unidentified key.
        function tab(shiftKey) {
          document.activeElement.dispatchEvent(
            new KeyboardEvent("keydown", {
              key: "Unidentified",
              code: "Tab",
              bubbles: true,
              cancelable: true,
              shiftKey,
            }),
          );
          return document.activeElement;
        }
        return first !== last && tab(true) === last && tab(false) === first;
      }),
      "code=Tab must wrap both ways",
    );
  }
  const resize = (width) => page.setViewportSize({ width, height: 720 });
  for (const [kind, title] of Object.entries({
    person: "人物",
    organization: "组织",
    project: "项目",
    topic: "主题",
  })) {
    await resize(1080);
    await page.goto(
      "http://localhost/documents?" + kind + "#/organization?category=" + kind,
    );
    await rail.waitFor();
    await rail.getByRole("heading", { name: title + "目录" }).waitFor();
    const search = rail.getByRole("searchbox");
    await search.focus();
    await page.evaluate(() => document.fonts.ready);
    await shot(kind);
    assert.equal(await page.locator(".cd-mobile-rail-bar").isVisible(), false);
    assert.equal(
      await page.locator(".cd-org-stage").evaluate((el) => el.inert),
      true,
    );
    assert.equal(
      await page
        .locator("button:visible")
        .filter({ hasText: "新建" + title })
        .count(),
      1,
    );
    assert.equal(
      await search.evaluate(
        (el) => getComputedStyle(el).boxShadow.match(/rgba?\(/g)?.length,
      ),
      1,
    );
    for (const select of await rail.locator("select").all()) {
      await page.keyboard.press("Tab");
      assert.ok(
        await select.evaluate(
          (el) =>
            document.activeElement === el &&
            getComputedStyle(el).appearance === "none" &&
            getComputedStyle(el).backgroundImage !== "none" &&
            el.clientWidth >= 75,
        ),
      );
      completed.push(
        `${kind}-${page.viewportSize().width}-${await select.getAttribute("aria-label")}`,
      );
    }
    await search.focus();
    for (let i = 0; i < 4; i++) {
      await page.keyboard.press("Shift+Tab");
      assert.ok(
        await rail.evaluate((el) => el.contains(document.activeElement)),
      );
    }
    assert.ok(await page.locator(".cd-sidebar").evaluate((el) => el.inert));
    await checkLoop(rail);
    await search.fill("跨类搜索");
    await button("+ 新建" + title).waitFor();
    await search.press("Escape");
    assert.equal(await search.inputValue(), "");
    assert.ok(await rail.isVisible());
    await page.keyboard.press("Escape");
    assert.ok(
      await button(title + "目录").evaluate(
        (el) => el === document.activeElement,
      ),
    );
    completed.push(`${kind}-${page.viewportSize().width}-focus`);
    await button(title + "目录").click();
    await resize(1081);
    await page.locator(".cd-rail-veil").waitFor({ state: "detached" });
    await rail.waitFor();
    completed.push(`${kind}-${page.viewportSize().width}-wide`);
    await search.focus();
    await resize(640);
    await page.waitForFunction(() =>
      document.activeElement.closest(".cd-mobile-rail-bar"),
    );
    await button(title + "目录").click();
    await page.keyboard.press("Escape");
    completed.push(`${kind}-${page.viewportSize().width}-drawer`);
    await resize(639);
    await page.waitForFunction(
      () => !document.querySelector("#pf-nav-options"),
    );
    assert.ok(
      await button(title + "目录").evaluate(
        (el) => el === document.activeElement,
      ),
      "closed drawer keeps focus at 639",
    );
    await button(title + "目录").click();
    await button("+ 新建" + title).click();
    await page.getByRole("heading", { name: "新建" + title }).waitFor();
    await rail.waitFor({ state: "hidden" });
    completed.push(`${kind}-${page.viewportSize().width}-create`);
  }
  for (const [route, selector, create] of [
    ["documents", ".cd-doc-rail", "新建文档"],
    ["workitems", ".cd-wi-rail", "新建"],
  ]) {
    await resize(820);
    await page.goto("http://localhost/documents?" + route + "#/" + route);
    const trigger = page.locator(".cd-mobile-rail-bar button").first();
    const panel = page.locator(selector);
    await trigger.waitFor();
    await trigger.click();
    await panel.waitFor();
    await shot(route);
    await checkLoop(panel);
    assert.equal(await button(create).count(), 1);
    assert.ok(await page.locator(".cd-dock-anchor").evaluate((el) => el.inert));
    for (let i = 0; i < 15; i++) {
      await page.keyboard.press("Tab");
      assert.ok(
        await panel.evaluate((el) => el.contains(document.activeElement)),
      );
    }
    await page.keyboard.press("Escape");
    await panel.waitFor({ state: "hidden" });
    assert.ok(await trigger.evaluate((el) => el === document.activeElement));
    completed.push(`${route}-${page.viewportSize().width}-focus`);
    await trigger.click();
    await resize(1081);
    await page.waitForFunction(
      () => !document.querySelector(".cd-mobile-rail-bar").inert,
    );
    completed.push(`${route}-${page.viewportSize().width}-wide`);
    await resize(1080);
    await panel.waitFor({ state: "hidden" });
    await trigger.click();
    await panel.getByRole("button", { name: create, exact: true }).click();
    await panel.waitFor({ state: "hidden" });
    if (route === "documents") {
      await page.waitForFunction(
        () =>
          document.querySelector(".cd-doc-title-input")?.value === "未命名文档",
      );
      assert.ok(
        await page
          .locator(".cd-doc-title-input")
          .evaluate((el) => el === document.activeElement),
      );
      completed.push(`${route}-${page.viewportSize().width}-create`);
      await resize(1440);
      await page.keyboard.press("Control+Backslash");
      await panel.waitFor({ state: "detached" });
      completed.push(`documents-${page.viewportSize().width}-collapse`);
      await resize(820);
      await trigger.click();
      await panel.waitFor();
      completed.push(`documents-${page.viewportSize().width}-reopen`);
    } else {
      await page.waitForFunction(
        () => document.activeElement.id === "new-wi-title",
      );
      completed.push(`${route}-${page.viewportSize().width}-create`);
    }
  }
  await resize(980);
  await page.goto(
    "http://localhost/documents?select#/organization?category=person",
  );
  await rail.locator(".cd-entity-row").first().press("Enter");
  await page.waitForFunction(() =>
    document.activeElement.matches(".cd-profile-name"),
  );
  await button("人物目录").click();
  await page.locator(".cd-rail-veil").click({ position: { x: 500, y: 60 } });
  assert.ok(
    await button("人物目录").evaluate((el) => el === document.activeElement),
  );
  completed.push(`${page.viewportSize().width}-close`);
  await page.evaluate(async () => {
    for (let i = 0; i < 26; i++) {
      const [sample] = await window.workspace.listEntities("person");
      await window.workspace.saveEntity({
        ...sample,
        ref: { id: "", kind: "", revision: 0 },
        name: "试验成员" + i,
        tags: ["试验"],
        affiliations: [
          {
            organizationName: i < 25 ? "甲公司" : "乙公司",
            departmentName: "研发部",
            organizationId: "",
            departmentId: "",
            title: "研究员",
            note: "",
            validFrom: "",
            validTo: "",
            isCurrent: true,
          },
        ],
      });
    }
    window.dispatchEvent(new Event("codesk:access-changed"));
  });
  await button("人物目录").click();
  await rail.getByText("27 份档案").waitFor();
  const org = rail.getByLabel("按组织筛选");
  const team = rail.getByLabel("按部门筛选");
  const tag = rail.getByLabel("按标签筛选");
  for (const select of [org, team, tag]) {
    await select.press("ArrowDown");
    await select.press("Enter");
    assert.ok(await select.inputValue());
    completed.push(
      `${page.viewportSize().width}-${select === org ? "org" : select === team ? "team" : "tag"}`,
    );
  }
  await rail.getByText("25 份档案").waitFor();
  await shot("filters");
  const list = rail.locator(".cd-org-rail-list");
  const bottom = await list.evaluate((el) => {
    el.scrollTop = el.scrollHeight;
    return el.scrollTop;
  });
  assert.ok(bottom > 0);
  await button("关闭").click();
  await button("人物目录").click();
  assert.equal(await list.evaluate((el) => el.scrollTop), bottom);
  completed.push(`${page.viewportSize().width}-scroll`);
  await org.press("ArrowDown");
  assert.equal(await team.inputValue(), "");
  await button("清空筛选").click();
  await button("关闭").click();
  completed.push(`${page.viewportSize().width}-clear`);
  await resize(320);
  await button("人物目录").click();
  await page.addStyleTag({
    content: ".cd-org-rail-list .cd-ws-row-main > span {font-size:28px}",
  });
  assert.ok(
    await rail
      .locator(".cd-entity-row")
      .first()
      .evaluate(
        (el) =>
          el.offsetHeight >= el.querySelector(".cd-ws-row-main").offsetHeight,
      ),
  );
  assert.ok(
    await list.evaluate((el) =>
      Array.from(el.children).every(
        (row, i) =>
          i === 0 ||
          row.getBoundingClientRect().top >=
            row.previousElementSibling.getBoundingClientRect().bottom,
      ),
    ),
  );
  await shot("narrow");
  completed.push(`${page.viewportSize().width}-narrow`);
  await resize(1280);
  await page.goto("http://localhost/documents?facts#/workspace");
  await page.locator(".cd-workbench").waitFor();
  const last = await page.evaluate(async () => {
    const ws = window.workspace;
    const [sample] = await ws.listEntities("person");
    const alias = {
      text: "松林",
      scope: "简称",
      source: "合成",
      validFrom: "",
      validTo: "",
    };
    const draft = {
      ...sample,
      ref: { id: "", kind: "", revision: 0 },
      aliases: [alias, { ...alias, text: "松林试点" }],
    };
    await ws.saveEntity({ ...draft, name: "同名项目", kind: "project" });
    let org;
    for (let i = 0; i < 51; i++)
      org = await ws.saveEntity({
        ...draft,
        name: "机构" + i,
        kind: "organization",
      });
    location.hash = "#/organization?category=organization";
    return org;
  });
  const search = rail.getByRole("searchbox");
  await search.fill("松林");
  await rail.getByText("全部分类 · 52 项").waitFor();
  await rail.getByText("机构50", { exact: true }).waitFor();
  const input = page.getByLabel("Personal Agent 指令输入");
  const choose = async (name) => {
    await input.fill("核实 @松林");
    const options = page.getByRole("listbox", { name: "参考对象" });
    const option = options.getByRole("option").filter({ hasText: name });
    await option.waitFor();
    assert.equal(await options.getByRole("option").count(), 52);
    await option.click();
  };
  await choose("机构50");
  const updated = await page.evaluate(async (org) => {
    const ws = window.workspace;
    const saved = await ws.saveEntity({ ...org, name: "新机构" });
    window.factQueries = [];
    const run = ws.searchChat;
    ws.searchChat = async (q) => {
      const page = await run(q);
      window.factQueries.push({ q, page });
      return page;
    };
    return saved.ref;
  }, last);
  assert.deepEqual(updated, { ...last.ref, revision: last.ref.revision + 1 });
  await choose("新机构");
  const chip = page.locator(".cd-ref-chips button");
  assert.equal(await chip.count(), 1);
  assert.match(await chip.innerText(), /新机构/);
  await chip.click();
  await input.fill("");
  await input.press("Escape");
  await search.fill("松林试点");
  await rail.getByText("新机构", { exact: true }).waitFor();
  assert.equal(await rail.locator(".cd-entity-row").count(), 52);
  await shot("facts-directory");
  await button("快捷搜索 (⌘K)").click();
  await page.getByLabel("本地全文搜索").fill("松林");
  await page.getByLabel("筛选来源类型").selectOption("档案与字段");
  await page.getByLabel("业务状态").fill("组织");
  await page.waitForFunction(
    () => window.factQueries.at(-1)?.q.states?.[0] === "organization",
  );
  await button("下一页").click();
  await button("上一页").waitFor();
  const pages = await page.evaluate(() => window.factQueries.slice(-2));
  assert.deepEqual(pages[0].q.kinds, ["entity"]);
  assert.deepEqual(pages[1].q, {
    ...pages[0].q,
    cursor: pages[0].page.nextCursor,
  });
  assert.equal(
    new Set(pages.flatMap(({ page }) => page.items.map((h) => h.ref.id))).size,
    51,
  );
  assert.deepEqual(
    pages[1].page.items.map((h) => h.ref),
    [updated],
  );
  await shot("facts-second");
  await page.locator(".cd-search-hit").filter({ hasText: "新机构" }).click();
  await page.getByRole("heading", { name: "新机构" }).waitFor();
  const params = new URLSearchParams(page.url().split("#/organization?")[1]);
  assert.equal(params.get("entity"), updated.id);
  assert.equal(params.get("revision"), String(updated.revision));
  assert.deepEqual(await page.evaluate(() => window.chatRequests), []);
  completed.push("identity-pages");
  await page.goto("http://localhost/documents?exchanges#/workspace");
  await page.locator(".cd-workbench").waitFor();
  const ids = await page.evaluate(async () => {
    const ws = window.workspace;
    const [p] = await ws.listEntities("person");
    const org = (name) =>
      ws.saveEntity({
        ...p,
        kind: "organization",
        name,
        ref: { id: "", kind: "", revision: 0 },
      });
    const list = ws.listExchanges;
    window.reads = [];
    ws.listExchanges = (id) => {
      window.reads.push(id);
      return list(id);
    };
    return [(await org("东圃")).ref.id, (await org("西圃")).ref.id, p.ref.id];
  });
  async function exchanges(index) {
    await page.evaluate(
      (id) =>
        (location.hash = "#/organization?entity=" + id + "&tab=exchanges"),
      ids[index],
    );
    await page
      .getByRole("heading", {
        name: ["东圃", "西圃", "林晨"][index],
        exact: true,
      })
      .waitFor();
    await button("记录交流").waitFor();
  }
  await exchanges(0);
  if (!(await page.getByLabel("交流主题").count()))
    await button("记录交流").click();
  await page.getByLabel("交流主题").fill("育苗复盘");
  await page.getByLabel("原始记录 / 摘要").fill("核对计划");
  await button("保存交流").click();
  await page.getByText("请选择至少一位参与人员。").waitFor();
  await page.locator(".cd-alias-bar").getByText("林晨").click();
  await button("保存交流").click();
  await page.getByText("已保存工作交流记录").waitFor();
  const saved = await page.evaluate(
    async (id) => (await window.workspace.listExchanges(id))[0],
    ids[2],
  );
  assert.deepEqual(saved.participants, [ids[2]]);
  for (const index of [1, 0]) {
    await exchanges(index);
    await page.getByText(/仅显示直接关联/).waitFor();
    assert.equal(await page.getByText("育苗复盘", { exact: true }).count(), 0);
  }
  await exchanges(2);
  await page.getByText("育苗复盘", { exact: true }).waitFor();
  await page.evaluate(
    async ([id, ref]) => {
      const ws = window.workspace;
      await ws.linkObjects({
        source: ref,
        target: (await ws.resolveEntity(id)).ref,
        role: "related",
      });
    },
    [ids[0], saved.ref],
  );
  await exchanges(0);
  await page.getByText("育苗复盘", { exact: true }).waitFor();
  await exchanges(1);
  await page.getByText(/仅显示直接关联/).waitFor();
  assert.equal(await page.getByText("育苗复盘", { exact: true }).count(), 0);
  assert.ok(
    await page.evaluate(() => window.reads.every((id) => id === "demo")),
  );
  completed.push("exchange-scope");
}).catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
