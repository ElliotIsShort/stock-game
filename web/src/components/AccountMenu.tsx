"use client";

import Link from "@/components/ServerLink";
import { usePathname } from "next/navigation";
import { useServerRouter } from "./ServerLink";
import { useEffect, useId, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { formatCloseTime } from "@fsm/shared";
import { gbp, profileHref, stockHref } from "@/lib/format";
import { setPrefs, usePrefs, type ThemePref } from "@/lib/prefs";
import { devlogSeenAt, isNewSince, useDevlog } from "@/lib/devlog";
import { playSound } from "@/lib/sound";
import { sendPasswordReset } from "@/lib/passwordReset";
import { useServerDocs } from "@/lib/serverNames";
import { Avatar } from "./Avatar";
import { useGame } from "./GameProvider";
import { CloseTimer } from "./MarketStrip";

const THEMES: { value: ThemePref; label: string; icon: string }[] = [
  { value: "system", label: "Auto", icon: "◐" },
  { value: "light", label: "Light", icon: "☀" },
  { value: "dark", label: "Dark", icon: "☾" },
];

/**
 * Account dropdown in the top bar (after easyui's origin-dropdown): the menu
 * grows out of the trigger's corner with a slight scale + inward slide.
 * Keyboard: Enter/Space/↓ opens, ↑/↓/Home/End move, Esc closes and returns
 * focus to the trigger, Tab closes.
 *
 * New account options go in the item list below. Preferences (theme, sound)
 * are per-device and live in lib/prefs.ts.
 */
export function AccountMenu() {
  const g = useGame();
  const path = usePathname();
  const router = useServerRouter();
  const menuId = useId();
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  const prefs = usePrefs();
  const diary = useDevlog();
  // Re-read on each render (opening/closing the menu, navigating) so a visit to the diary clears it.
  const hasNewUpdate = Boolean(diary.entries[0] && isNewSince(diary.entries[0], devlogSeenAt()));
  const me = g.me ? g.playerById.get(g.me.uid) : undefined;
  const name = me?.displayName ?? g.user?.displayName ?? g.user?.email ?? "Account";
  const uid = me?.uid ?? g.user?.uid ?? "";
  // Only people in two or more servers can see (or need) any of this.
  const serverDocs = useServerDocs(g.showServerUi ? g.memberships : []);

  // Close on navigation.
  useEffect(() => setOpen(false), [path]);

  // "Change password" sends the reset email to your own address: no re-authentication flow needed.
  // Only for email/password accounts (Google sign-ins manage their password at Google).
  const hasPassword = Boolean(g.user?.email && g.user.providerData.some((p) => p.providerId === "password"));
  const [toast, setToast] = useState<string | null>(null);
  const [sendingReset, setSendingReset] = useState(false);
  useEffect(() => {
    if (!toast) return;
    const id = window.setTimeout(() => setToast(null), 8000);
    return () => window.clearTimeout(id);
  }, [toast]);
  async function changePassword() {
    if (!g.user?.email || sendingReset) return;
    setOpen(false);
    setSendingReset(true);
    const res = await sendPasswordReset(g.user.email);
    setSendingReset(false);
    setToast(res.ok ? `We've emailed a link to ${g.user.email} to set a new password. Check your spam folder if it doesn't arrive.` : res.message);
  }

  // Close on outside press.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [open]);

  const items = () => [
    ...(menuRef.current?.querySelectorAll<HTMLElement>(
      ':is([role="menuitem"], [role="menuitemradio"], [role="menuitemcheckbox"]):not([aria-disabled="true"])',
    ) ?? []),
  ];
  const focusItem = (which: "first" | "last") => {
    // Wait a frame so the menu is visible (and focusable) before moving focus.
    requestAnimationFrame(() => {
      const list = items();
      (which === "first" ? list[0] : list[list.length - 1])?.focus();
    });
  };

  function togglePreview() {
    const next = !g.previewingAsPlayer;
    g.setPreviewAsPlayer(next);
    setOpen(false);
    // The admin page is empty for players, so leave it when switching to the player view.
    if (next && path.startsWith("/admin")) router.push("/");
  }

  function close(returnFocus: boolean) {
    setOpen(false);
    if (returnFocus) triggerRef.current?.focus();
  }

  function onTriggerKey(e: KeyboardEvent<HTMLButtonElement>) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      setOpen(true);
      focusItem(e.key === "ArrowDown" ? "first" : "last");
    }
  }

  function onMenuKey(e: KeyboardEvent<HTMLDivElement>) {
    const list = items();
    const i = list.indexOf(document.activeElement as HTMLElement);
    if (e.key === "Escape") {
      e.preventDefault();
      close(true);
    } else if (e.key === "Tab") {
      setOpen(false);
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const next = e.key === "ArrowDown" ? (i + 1) % list.length : (i - 1 + list.length) % list.length;
      list[next]?.focus();
    } else if (e.key === "Home" || e.key === "End") {
      e.preventDefault();
      list[e.key === "Home" ? 0 : list.length - 1]?.focus();
    }
  }

  return (
    <div className="account" ref={rootRef}>
      <button
        ref={triggerRef}
        type="button"
        className="account-trigger"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={menuId}
        onClick={() => {
          setOpen((o) => !o);
          if (!open) focusItem("first");
        }}
        onKeyDown={onTriggerKey}
      >
        <span className="account-avatar">
          <Avatar uid={uid} name={name} size={28} />
          {hasNewUpdate && <span className="diary-dot on-avatar" aria-hidden="true" />}
        </span>
        <span className="account-name">{name}</span>
        <svg className="account-chevron" width="14" height="14" viewBox="0 0 24 24" aria-hidden="true" fill="none" stroke="currentColor" strokeWidth="2.25" strokeLinecap="round" strokeLinejoin="round">
          <path d="M6 9l6 6 6-6" />
        </svg>
        <span className="sr-only">Account menu{hasNewUpdate ? " (new dev diary update)" : ""}</span>
      </button>

      <div id={menuId} ref={menuRef} className="account-menu" role="menu" aria-label="Account" data-open={open || undefined} onKeyDown={onMenuKey}>
        <div className="account-head" role="presentation">
          <Avatar uid={uid} name={name} size={40} />
          <div>
            <strong>{name}</strong>
            {g.user?.email && <div className="muted small account-email">{g.user.email}</div>}
          </div>
        </div>
        {(me || g.state) && (
          <dl className="account-facts small" role="presentation">
            {me && (
              <>
                <dt>Cash</dt>
                <dd>{gbp(me.cash)}</dd>
                <dt>Net worth</dt>
                <dd>{gbp(me.netWorth)}</dd>
              </>
            )}
            {g.state && (
              <>
                <dt>Week {g.state.currentWeek}</dt>
                <dd><CloseTimer prefix="closes in " /></dd>
              </>
            )}
          </dl>
        )}

        {g.showServerUi && (
          <>
            <div className="account-sep" role="separator" />
            <div className="account-label muted small" role="presentation">Switch server</div>
            {g.memberships.map((id) => (
              <button
                key={id}
                type="button"
                role="menuitemradio"
                aria-checked={id === g.serverId}
                className="account-item"
                onClick={() => {
                  setOpen(false);
                  if (id !== g.serverId) g.switchServer(id);
                }}
              >
                <span>{serverDocs.docs.get(id)?.name ?? id}</span>
                {id === g.serverId && <span className="muted small">Current</span>}
              </button>
            ))}
          </>
        )}

        <div className="account-sep" role="separator" />
        {me?.marginCall && (
          <Link href="/portfolio/#margin" role="menuitem" className="account-item danger margin-item" onClick={() => setOpen(false)}>
            <span>🚨 Margin call: raise {gbp(me.marginCall.shortfall)}</span>
            <span className="small">By {formatCloseTime(me.marginCall.deadline)} (UK time), or holdings are force-sold</span>
          </Link>
        )}
        {me && (
          <>
            <MenuLink href={profileHref(me.uid)} onSelect={() => setOpen(false)} hint="Badges, history and Discord">
              My profile
            </MenuLink>
            <MenuLink href={stockHref(me.uid)} onSelect={() => setOpen(false)} hint="Price, holders, ticker and photo">
              My stock
            </MenuLink>
          </>
        )}
        {g.isRealAdmin && (
          <button type="button" role="menuitem" className="account-item" onClick={togglePreview}>
            <span>{g.previewingAsPlayer ? "Exit player view" : "View as player"}</span>
            <span className="muted small">{g.previewingAsPlayer ? "Show admin tools again" : "Hide admin tools to see what players see"}</span>
          </button>
        )}
        <MenuLink href="/rules/" onSelect={() => setOpen(false)}>Rules</MenuLink>
        <MenuLink href="/changelog/" onSelect={() => setOpen(false)} hint={hasNewUpdate ? `New: ${diary.entries[0].title}` : undefined}>
          Dev diary{hasNewUpdate && <span className="diary-dot" aria-label="(new update)" />}
        </MenuLink>

        <div className="account-sep" role="separator" />
        <div className="account-label muted small" role="presentation">Preferences</div>
        <div className="account-theme" role="group" aria-label="Theme">
          {THEMES.map((t) => (
            <button
              key={t.value}
              type="button"
              role="menuitemradio"
              aria-checked={prefs.theme === t.value}
              className="account-theme-option"
              onClick={() => setPrefs({ theme: t.value })}
            >
              <span aria-hidden="true">{t.icon}</span> {t.label}
            </button>
          ))}
        </div>
        <button
          type="button"
          role="menuitemcheckbox"
          aria-checked={prefs.sound}
          className="account-item account-toggle"
          onClick={() => {
            setPrefs({ sound: !prefs.sound });
            // A preview, so you know it's working (only plays when turning on).
            playSound("success");
          }}
        >
          <span>Sounds</span>
          <span className="switch" aria-hidden="true" data-on={prefs.sound || undefined} />
        </button>

        <div className="account-sep" role="separator" />
        {hasPassword && (
          <button type="button" role="menuitem" className="account-item" onClick={changePassword} aria-disabled={sendingReset || undefined}>
            <span>Change password</span>
            <span className="muted small">Emails you a link to set a new one</span>
          </button>
        )}
        <button
          type="button"
          role="menuitem"
          className="account-item danger"
          onClick={() => {
            setOpen(false);
            void g.signOut();
          }}
        >
          Sign out
        </button>
      </div>
      {toast && (
        <div className="toast" role="status">
          <span>{toast}</span>
          <button type="button" className="link" onClick={() => setToast(null)} aria-label="Dismiss">✕</button>
        </div>
      )}
    </div>
  );
}

function MenuLink({ href, hint, onSelect, children }: { href: string; hint?: string; onSelect: () => void; children: ReactNode }) {
  return (
    <Link href={href} role="menuitem" className="account-item" onClick={onSelect}>
      <span>{children}</span>
      {hint && <span className="muted small">{hint}</span>}
    </Link>
  );
}
