import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import test from "node:test";
import { runInNewContext } from "node:vm";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ts from "typescript";

import type { PlayerNotification } from "../../server/player-notifications.ts";
import type NotificationCenter from "./notification-center.tsx";

const require = createRequire(import.meta.url);
const source = ts.transpileModule(
  await readFile(new URL("./notification-center.tsx", import.meta.url), "utf8"),
  { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX, target: ts.ScriptTarget.ES2022 } },
).outputText;
const notifications: PlayerNotification[] = [false, true].map((read, index) => ({
  _id: `notification-${index}`, user_id: "player", kind: "success",
  message: `Auction ${index + 1} completed`, read, created_at: "2026-12-12T12:00:00.000Z",
}));

function load(react: unknown = React, globals: Record<string, unknown> = {}) {
  return runInNewContext(`${source}\nexports.default`, {
    exports: {},
    require(id: string) {
      if (id === "react") return react;
      if (id === "react/jsx-runtime") return require(id);
      if (id === "next/navigation") return { useRouter: () => ({ replace() {}, refresh() {} }) };
      if (id === "@/components/icon-button/icon-button") return {
        default: (props: { "aria-label": string; badge: number | null }) =>
          React.createElement("button", { "aria-label": props["aria-label"] }, props.badge),
      };
      if (id === "@/components/floating-popover") return {
        FloatingPopover: ({ children }: { children: React.ReactNode }) =>
          React.createElement("span", { role: "dialog" }, children),
      };
      assert.fail(`Unexpected dependency: ${id}`);
    },
    ...globals,
  }) as typeof NotificationCenter;
}

type ElementProps = {
  children?: React.ReactNode;
  onClick?: () => void | Promise<void>;
  onDismiss?: () => void;
  disabled?: boolean;
};

function button(node: React.ReactNode, label: string): ElementProps | undefined {
  if (!React.isValidElement<ElementProps>(node)) return;
  if (node.type === "button" && node.props.children === label) return node.props;
  for (const child of React.Children.toArray(node.props.children)) {
    const found = button(child, label);
    if (found) return found;
  }
}

function harness() {
  const slots: unknown[] = [];
  let index = 0;
  const requests: { url: string; method: string }[] = [];
  const Component = load({
    useState(initial: unknown) {
      const position = index++;
      if (!(position in slots)) slots[position] = initial;
      return [slots[position], (next: unknown) => {
        slots[position] = typeof next === "function" ? next(slots[position]) : next;
      }];
    },
    useRef(value: unknown) { return { current: value }; },
    useCallback(callback: unknown) { return callback; },
    useEffect() {},
  }, {
    fetch: async (url: string, options: RequestInit) => {
      requests.push({ url, method: options.method! });
      return { ok: true, status: 200 };
    },
  });
  return {
    requests,
    render() {
      index = 0;
      const tree = Component({ initialNotifications: notifications });
      const children = React.Children.toArray(tree.props.children) as React.ReactElement<ElementProps>[];
      return {
        tree, html: renderToStaticMarkup(tree),
        toggle: children[0].props.onClick!,
        dismiss: children[1]?.props.onDismiss,
      };
    },
  };
}

test("notification SSR includes the unread bell but no hidden popover controls or local timestamps", () => {
  const Component = load();
  for (const initialNotifications of [[], notifications]) {
    const html = renderToStaticMarkup(React.createElement(Component, { initialNotifications }));
    assert.match(html, initialNotifications.length ? /aria-label="Notifications, 1 unread"/ : /aria-label="Notifications"/);
    assert.doesNotMatch(html, /role="dialog"|mark all read|clear all|<time|Auction \d completed/);
  }
});

test("notification contents mount on opening and unmount on dismissal without losing unread state", () => {
  const ui = harness();
  ui.render().toggle();
  const open = ui.render();
  assert.match(open.html, /role="dialog"/);
  assert.match(open.html, /Auction 1 completed/);
  assert.match(open.html, /<time dateTime="2026-12-12T12:00:00.000Z">/);
  assert.equal(button(open.tree, "mark all read")?.disabled, false);
  assert.equal(button(open.tree, "clear all")?.disabled, false);
  open.dismiss!();
  const closed = ui.render();
  assert.doesNotMatch(closed.html, /role="dialog"|<time/);
  assert.match(closed.html, /aria-label="Notifications, 1 unread"/);
});

test("the lazily opened notification controls still mark all read and clear all", async () => {
  const ui = harness();
  ui.render().toggle();
  await button(ui.render().tree, "mark all read")!.onClick!();
  const read = ui.render();
  assert.equal(button(read.tree, "mark all read")?.disabled, true);
  assert.equal(button(read.tree, "clear all")?.disabled, false);
  assert.match(read.html, /Auction 1 completed/);
  await button(read.tree, "clear all")!.onClick!();
  const cleared = ui.render();
  assert.equal(button(cleared.tree, "mark all read")?.disabled, true);
  assert.equal(button(cleared.tree, "clear all")?.disabled, true);
  assert.doesNotMatch(cleared.html, /Auction \d completed|<time/);
  assert.deepEqual(ui.requests, [
    { url: "/api/play/notifications", method: "PATCH" },
    { url: "/api/play/notifications", method: "DELETE" },
  ]);
});
