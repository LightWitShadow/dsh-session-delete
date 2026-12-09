/**
 * @gundyagi/dsh-session-delete — Client half.
 *
 * Contributes "删除会话 / Delete session" to each sidebar session row's "..."
 * menu (`sidebar.workspaces.session.menu.item`, order 500, next to the
 * official pin/rename/fork/archive rows) and a `shell.overlay` confirmation
 * dialog modeled on the workspace-delete dialog.
 *
 * The dialog first asks the host half for a preview: deleting a session also
 * deletes its subagent descendants, so the rows that would go with it are
 * listed up front (scrollable when there are many). Confirming POSTs the real
 * deletion; the rows disappear on every client via `api-session/removed`.
 *
 * Per plugin practices this module must not require harness client packages:
 * markup, styling, and behavior are cloned from the shipped primitives with
 * an `msd-` class prefix and only `--dsw-alias-*` theme tokens.
 */
window.__ModuleLoader__.load({
    id: '@gundyagi/dsh-session-delete',
    factory(require) {
        const React = require('react');
        const h = React.createElement;
        const NS = 'session-delete';

        //#region locale
        const zh = {
            'menu.delete': '删除会话',
            'dialog.title': '删除会话',
            'dialog.desc': '将永久删除“{title}”的完整会话记录（含日志文件）。此操作不可恢复。',
            'dialog.descWithChildren': '将永久删除“{title}”及其 {count} 个子代理会话（含日志文件）。此操作不可恢复。',
            'dialog.descChecking': '将永久删除“{title}”及其子代理会话（正在检查子会话列表）。此操作不可恢复。',
            'dialog.descUnknown': '将永久删除“{title}”及其子代理会话。此操作不可恢复。',
            'dialog.cancel': '取消',
            'dialog.confirm': '删除',
            'dialog.pending': '正在删除…',
            'dialog.failed': '删除失败：{error}',
            'dialog.close': '关闭',
            'dialog.checking': '正在检查子代理会话…',
            'dialog.children': '子代理会话（{count}）',
            'dialog.childFallback': '子会话 {id}',
            'dialog.activity.running': '运行中',
            'dialog.activity.inactive': '已停止',
            'dialog.mode.continuable': '可续',
            'dialog.mode.oneShot': '一次性',
            'dialog.truncated': '列表已截断，共 {total} 个子代理会话。',
            'dialog.previewFailed': '无法读取子代理会话列表；仍可删除该会话。',
        };
        const en = {
            'menu.delete': 'Delete session',
            'dialog.title': 'Delete session',
            'dialog.desc': 'This permanently deletes the entire session record of "{title}", including log files. This cannot be undone.',
            'dialog.descWithChildren': 'This permanently deletes "{title}" and its {count} subagent session(s), including log files. This cannot be undone.',
            'dialog.descChecking': 'This permanently deletes "{title}" and its subagent sessions (checking the list). This cannot be undone.',
            'dialog.descUnknown': 'This permanently deletes "{title}" and its subagent sessions. This cannot be undone.',
            'dialog.cancel': 'Cancel',
            'dialog.confirm': 'Delete',
            'dialog.pending': 'Deleting…',
            'dialog.failed': 'Delete failed: {error}',
            'dialog.close': 'Close',
            'dialog.checking': 'Checking subagent sessions…',
            'dialog.children': 'Subagent sessions ({count})',
            'dialog.childFallback': 'Subagent {id}',
            'dialog.activity.running': 'running',
            'dialog.activity.inactive': 'stopped',
            'dialog.mode.continuable': 'continuable',
            'dialog.mode.oneShot': 'one-shot',
            'dialog.truncated': 'List truncated; {total} subagent sessions in total.',
            'dialog.previewFailed': 'The subagent list could not be read; the session can still be deleted.',
        };
        /** Locale lookup with interpolation and a zh fallback when t is absent. */
        function tt(t, key, params) {
            try {
                const value = typeof t === 'function' ? t(key, params) : undefined;
                if (typeof value === 'string' && value.length > 0) return value;
            } catch { /* fall back */ }
            const template = zh[key] ?? key;
            return template.replace(/\{(\w+)\}/g, (_, k) => {
                const replacement = params ? params[k] : undefined;
                return replacement === undefined || replacement === null ? '' : String(replacement);
            });
        }
        //#endregion

        //#region pending-request store
        function createSnapshotStore(initial) {
            let current = initial;
            const listeners = new Set();
            return {
                subscribe(listener) { listeners.add(listener); return () => { listeners.delete(listener); }; },
                getSnapshot: () => current,
                set(next) {
                    if (next === current) return;
                    current = next;
                    for (const listener of [...listeners]) listener();
                },
            };
        }
        const deleteRequest = createSnapshotStore(null);
        //#endregion

        //#region host calls
        async function callHost(payload) {
            const response = await fetch('/api/session-delete', {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(payload),
            });
            let body = null;
            try { body = await response.json(); } catch { /* error path below */ }
            if (!response.ok || body === null || body.ok !== true) {
                throw new Error(body !== null && typeof body.error === 'string' && body.error.length > 0 ? body.error : `HTTP ${String(response.status)}`);
            }
            return body;
        }
        function deleteSessionOnHost(sessionId) {
            return callHost({ sessionId });
        }
        function previewSessionOnHost(sessionId) {
            return callHost({ sessionId, preview: true });
        }
        //#endregion

        //#region icons (cloned geometry, currentColor strokes)
        function TrashIcon() {
            return h('svg', {
                viewBox: '0 0 16 16', width: 14, height: 14, fill: 'none',
                stroke: 'currentColor', 'stroke-width': 1.2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
                'aria-hidden': true,
            },
                h('path', { d: 'M2.5 4.5h11' }),
                h('path', { d: 'M6.5 2.5h3' }),
                h('path', { d: 'M4 4.5l.6 8.1a1.3 1.3 0 0 0 1.3 1.2h4.2a1.3 1.3 0 0 0 1.3-1.2l.6-8.1' }),
                h('path', { d: 'M6.7 7.3v3.9' }),
                h('path', { d: 'M9.3 7.3v3.9' }));
        }
        function CloseIcon() {
            return h('svg', {
                viewBox: '0 0 16 16', width: 14, height: 14, fill: 'none',
                stroke: 'currentColor', 'stroke-width': 1.3, 'stroke-linecap': 'round',
                'aria-hidden': true,
            },
                h('path', { d: 'M4 4l8 8' }),
                h('path', { d: 'M12 4l-8 8' }));
        }
        //#endregion

        //#region menu item (clone of the shipped MenuItemButton markup)
        function DeleteSessionMenuItem({ sessionId, displayTitle, useMenuOpenState, t, requestDelete }) {
            // The hole injects `menuOpenState` as a hook factory; calling it returns
            // the [state, setState] pair (the contract the shipped rows use).
            const menuState = typeof useMenuOpenState === 'function' ? useMenuOpenState() : undefined;
            const setMenuOpen = Array.isArray(menuState) ? menuState[1] : undefined;
            return h('div', { className: 'msd-itemWrap' },
                h('div', { className: 'msd-separator', role: 'separator' }),
                h('button', {
                    type: 'button',
                    role: 'menuitem',
                    className: 'msd-item msd-danger',
                    onClick: () => {
                        if (typeof setMenuOpen === 'function') setMenuOpen(false);
                        requestDelete(sessionId, displayTitle);
                    },
                },
                    h('span', { className: 'msd-itemIcon' }, h(TrashIcon, null)),
                    h('span', { className: 'msd-itemLabel' }, tt(t, 'menu.delete'))));
        }
        //#endregion

        //#region confirm dialog (clone of the shipped Modal structure)
        function DeleteConfirmDialog({ deleteSession, previewSession, t }) {
            const request = React.useSyncExternalStore(deleteRequest.subscribe, deleteRequest.getSnapshot);
            if (request === null) return null;
            return h(DeleteConfirmForm, { ...request, deleteSession, previewSession, t }, request.sessionId);
        }

        function DeleteConfirmForm({ sessionId, displayTitle, deleteSession, previewSession, t }) {
            const [busy, setBusy] = React.useState(false);
            const [error, setError] = React.useState(null);
            const [preview, setPreview] = React.useState({ phase: 'loading', children: [], total: 0, truncated: false });
            React.useEffect(() => {
                let live = true;
                Promise.resolve()
                    .then(() => previewSession(sessionId))
                    .then((result) => {
                        if (!live) return;
                        const children = Array.isArray(result.descendants) ? result.descendants : [];
                        setPreview({ phase: 'ready', children, total: typeof result.total === 'number' ? result.total : children.length, truncated: result.truncated === true });
                    })
                    .catch(() => { if (live) setPreview({ phase: 'failed', children: [], total: 0, truncated: false }); });
                return () => { live = false; };
            }, [sessionId, previewSession]);
            const close = () => { if (!busy) deleteRequest.set(null); };
            const confirm = () => {
                setBusy(true);
                setError(null);
                Promise.resolve()
                    .then(() => deleteSession(sessionId))
                    .then(() => { deleteRequest.set(null); })
                    .catch((reason) => {
                        setBusy(false);
                        setError(tt(t, 'dialog.failed', { error: reason instanceof Error ? reason.message : String(reason) }));
                    });
            };
            const childCount = preview.phase === 'ready' ? preview.children.length : 0;
            // The preview decides the wording, so an unfinished or failed check
            // must not claim the deletion removes only this session.
            const descKey = preview.phase === 'loading' ? 'dialog.descChecking'
                : preview.phase === 'failed' ? 'dialog.descUnknown'
                    : childCount > 0 ? 'dialog.descWithChildren' : 'dialog.desc';
            const metaOf = (child) => {
                const parts = [];
                if (typeof child.activity === 'string') parts.push(tt(t, `dialog.activity.${child.activity}`));
                if (typeof child.mode === 'string') parts.push(tt(t, child.mode === 'continuable' ? 'dialog.mode.continuable' : 'dialog.mode.oneShot'));
                return parts.join(' · ');
            };
            return h('div', {
                className: 'msd-modalRoot',
                tabIndex: -1,
                onKeyDown: (event) => { if (event.key === 'Escape' && !busy) { event.stopPropagation(); close(); } },
            },
                h('div', { className: 'msd-modalMask', onClick: close, 'aria-hidden': true }),
                h('div', {
                    className: 'msd-modalDialog', role: 'dialog', 'aria-modal': true, 'aria-label': tt(t, 'dialog.title'),
                },
                    h('div', { className: 'msd-modalHeader' },
                        h('h2', { className: 'msd-modalTitle' }, tt(t, 'dialog.title')),
                        h('button', {
                            type: 'button', className: 'msd-modalClose', 'aria-label': tt(t, 'dialog.close'),
                            disabled: busy, onClick: close, autoFocus: true,
                        }, h(CloseIcon, null))),
                    h('p', { className: 'msd-modalDesc' }, tt(t, descKey, { title: displayTitle, count: preview.total })),
                    h('div', { className: 'msd-modalBody' },
                        preview.phase === 'loading' ? h('div', { className: 'msd-modalStatus', role: 'status' }, tt(t, 'dialog.checking')) : null,
                        childCount > 0 ? h('div', { className: 'msd-modalListTitle' }, tt(t, 'dialog.children', { count: preview.total })) : null,
                        childCount > 0 ? h('ul', { className: 'msd-modalList', 'aria-label': tt(t, 'dialog.children', { count: preview.total }) },
                            preview.children.map((child) => h('li', { className: 'msd-modalListItem', key: child.id },
                                h('span', { className: 'msd-modalListLabel', title: child.label ?? child.id },
                                    typeof child.label === 'string' && child.label.length > 0 ? child.label : tt(t, 'dialog.childFallback', { id: child.id.slice(0, 8) })),
                                h('span', { className: 'msd-modalListMeta' }, metaOf(child))))) : null,
                        preview.truncated ? h('div', { className: 'msd-modalHint' }, tt(t, 'dialog.truncated', { total: preview.total })) : null,
                        preview.phase === 'failed' ? h('div', { className: 'msd-modalHint' }, tt(t, 'dialog.previewFailed')) : null,
                        busy ? h('div', { className: 'msd-modalStatus', role: 'status' }, tt(t, 'dialog.pending')) : null,
                        error !== null ? h('div', { className: 'msd-modalError', role: 'alert' }, error) : null),
                    h('div', { className: 'msd-modalFooter' },
                        h('button', { type: 'button', className: 'msd-button msd-outline', disabled: busy, onClick: close }, tt(t, 'dialog.cancel')),
                        h('button', {
                            type: 'button', className: 'msd-button msd-outline msd-deleteAction',
                            // Never confirm before the preview resolved: the wording (and
                            // the user's expectation) depends on it.
                            disabled: busy || preview.phase === 'loading',
                            onClick: confirm,
                        }, tt(t, 'dialog.confirm')))));
        }
        //#endregion

        //#region styles (cloned from shipped primitives, msd- prefix, theme tokens only)
        const CSS = `
.msd-itemWrap{position:relative}
.msd-separator{height:.5px;margin:3px 2px;background:var(--dsw-alias-border-l2)}
.msd-item{display:flex;align-items:center;gap:6px;width:100%;min-height:34px;padding:6px 8px;border:none;border-radius:var(--dsw-radius-md);background:transparent;cursor:pointer;font-size:13px;line-height:20px;color:var(--dsw-alias-label-primary);text-align:left}
.msd-item:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.msd-item:focus-visible:not(:disabled){background:var(--dsw-alias-interactive-bg-hover);outline:none}
.msd-itemIcon{display:inline-flex;flex:none;width:14px;height:14px;align-items:center;justify-content:center;color:var(--dsw-alias-menu-icon)}
.msd-itemLabel{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.msd-danger{color:var(--dsw-alias-state-error-primary)}
.msd-danger .msd-itemIcon{color:var(--dsw-alias-state-error-primary)}
.msd-danger:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-danger)}
.msd-danger:focus-visible:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-danger);outline:none}
.msd-modalRoot{pointer-events:auto;position:fixed;inset:0;z-index:1000;display:flex;align-items:center;justify-content:center;padding:max(24px,var(--dsh-frame-overlay-top,24px)) 24px}
.msd-modalMask{position:absolute;inset:var(--dsh-frame-chrome-top,0px) 0 0;backdrop-filter:var(--dsw-mask-blur);background:var(--dsw-alias-bg-mask-1)}
.msd-modalDialog{box-sizing:border-box;position:relative;z-index:1;display:flex;flex-direction:column;gap:20px;width:min(420px,100%);padding:0 0 24px;overflow:hidden;border:0;border-radius:var(--dsw-radius-panel);background:var(--dsw-alias-bg-layer-2);box-shadow:var(--dsw-elevation-prominent)}
.msd-modalDialog:focus{outline:none}
.msd-modalHeader{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:22px 14px 12px 24px}
.msd-modalTitle{margin:0;font-size:16px;line-height:24px;font-weight:500;color:var(--dsw-alias-label-primary)}
.msd-modalClose{flex:none;display:inline-flex;align-items:center;justify-content:center;width:28px;height:28px;border:none;border-radius:var(--dsw-radius-sm);background:transparent;cursor:pointer;color:var(--dsw-alias-label-secondary)}
.msd-modalClose:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.msd-modalDesc{margin:0;padding:0 24px;font-size:14px;line-height:22px;color:var(--dsw-alias-label-primary)}
.msd-modalBody{display:flex;flex-direction:column;min-width:0;margin-top:20px;padding:0 24px}
.msd-modalListTitle{margin:0 0 6px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-secondary)}
.msd-modalList{margin:0;padding:4px 0;list-style:none;max-height:168px;overflow-y:auto;border:.5px solid var(--dsw-alias-border-l1);border-radius:var(--dsw-radius-md);--dsh-scrollbar-thumb:var(--dsw-alias-scrollbar-bg-l2);--dsh-scrollbar-thumb-hover:var(--dsw-alias-scrollbar-hover-l2)}
.msd-modalListItem{display:flex;align-items:center;gap:8px;padding:4px 12px;font-size:12px;line-height:18px;color:var(--dsw-alias-label-primary)}
.msd-modalListLabel{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.msd-modalListMeta{flex:none;color:var(--dsw-alias-label-tertiary);font-size:11px;line-height:16px}
.msd-modalHint{margin-top:6px;color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:18px}
.msd-modalStatus{color:var(--dsw-alias-label-secondary);font-size:12px;line-height:18px}
.msd-modalError{color:var(--dsw-alias-state-error-primary);margin-top:8px;font-size:12px;line-height:18px}
.msd-modalFooter{display:flex;align-items:center;justify-content:flex-end;gap:8px;padding:0 24px}
.msd-button{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:4px;border:none;border-radius:var(--dsw-radius-md);cursor:pointer;font-size:14px;line-height:22px;color:var(--dsw-alias-label-primary);background:transparent;padding:0 14px;height:36px}
.msd-button:disabled{cursor:not-allowed;opacity:.4}
.msd-outline{border:.5px solid var(--dsw-alias-border-l3);background:transparent}
.msd-outline:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}
.msd-deleteAction:not(:disabled){color:var(--dsw-alias-state-error-primary)}
`;
        function installStyles() {
            const TAG = 'data-plugin="@gundyagi/dsh-session-delete"';
            if (document.querySelector(`style[${TAG}]`) !== null) return () => { };
            const element = document.createElement('style');
            element.setAttribute('data-plugin', '@gundyagi/dsh-session-delete');
            element.textContent = CSS;
            document.head.appendChild(element);
            return () => { element.remove(); };
        }
        //#endregion

        return {
            inject: ['slots', 'locale'],
            apply(ctx) {
                ctx.effect(() => installStyles(), 'session-delete: styles');
                try {
                    ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'session-delete: locale');
                } catch { /* locale optional */ }
                ctx.slots.inject('sidebar.workspaces.session.menu.item', () => ctx.slots.register({
                    name: 'sidebar.workspaces.session.menu.item', id: 'delete', order: 500, locale: NS,
                    inject: () => ({ requestDelete: (sessionId, displayTitle) => { deleteRequest.set({ sessionId, displayTitle }); } }),
                }, DeleteSessionMenuItem));
                ctx.slots.inject('shell.overlay', () => ctx.slots.register({
                    name: 'shell.overlay', id: 'session-delete-confirm', locale: NS,
                    inject: () => ({
                        previewSession: previewSessionOnHost,
                        deleteSession: async (sessionId) => {
                            const result = await deleteSessionOnHost(sessionId);
                            // The remote removal event already drops ordinary rows;
                            // this pull also retires specialized rows (durable
                            // subagent entries keep their row on that event).
                            try { ctx.get('sessions')?.refresh?.(); } catch { /* optional */ }
                            return result;
                        },
                    }),
                }, DeleteConfirmDialog));
            },
        };
    },
});
