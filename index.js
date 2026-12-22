/* ==========================================================================
   SillyTavern Third-Party Extension: ST Vault Exporter (酒馆归档箱联动)
   放入路径: SillyTavern/public/scripts/extensions/third-party/st-vault-exporter/
   功能:
   1. 情况 A: 一键将当前聊天（或指定楼层区间）+ 角色/人设宏 + 头像缩略图 + 当前生效正则
      通过本机 HTTP POST 直传进安卓「酒馆归档箱」App (默认 http://127.0.0.1:9527)，完全绕过剪贴板！
   2. 情况 B: 若本地端口未开启或为远程云酒馆，自动回退/支持一键下载 .stbox.json 归档包。
   ========================================================================== */

(() => {
  const EXT_KEY = 'st_vault_exporter';
  const DEFAULT_SETTINGS = {
    endpoint: 'http://127.0.0.1:9527',
    defaultFolder: '酒馆归档',
    includeRegexSnapshot: true,
    includeAvatarThumb: true,
    deleteAfterPush: false,
  };

  function getCtx() {
    if (typeof SillyTavern !== 'undefined' && typeof SillyTavern.getContext === 'function') {
      return SillyTavern.getContext();
    }
    return null;
  }

  function getSettings() {
    const ctx = getCtx();
    if (!ctx) return { ...DEFAULT_SETTINGS };
    if (!ctx.extensionSettings[EXT_KEY]) {
      ctx.extensionSettings[EXT_KEY] = { ...DEFAULT_SETTINGS };
    }
    return Object.assign({}, DEFAULT_SETTINGS, ctx.extensionSettings[EXT_KEY]);
  }

  function saveSettings(patch) {
    const ctx = getCtx();
    if (!ctx) return;
    ctx.extensionSettings[EXT_KEY] = Object.assign(getSettings(), patch);
    if (typeof ctx.saveSettingsDebounced === 'function') {
      ctx.saveSettingsDebounced();
    }
  }

  function notify(type, msg) {
    if (typeof toastr !== 'undefined' && toastr[type]) {
      toastr[type](msg, '酒馆归档箱');
    } else {
      console.log(`[ST Vault][${type}]`, msg);
    }
  }

  /**
   * Convert character avatar image on screen into a compact 96x96 DataURL thumbnail
   * so archived records keep their avatar even after leaving SillyTavern.
   */
  async function captureCharacterAvatarThumb() {
    try {
      const imgEl = document.querySelector('#avatar_load_preview, .mes:not([is_user="true"]) .avatar img');
      if (!imgEl || !imgEl.src) return '';
      const img = new Image();
      img.crossOrigin = 'anonymous';
      await new Promise((res, rej) => {
        img.onload = res;
        img.onerror = rej;
        img.src = imgEl.src;
      });
      const size = 96;
      const canvas = document.createElement('canvas');
      canvas.width = size;
      canvas.height = size;
      const c2d = canvas.getContext('2d');
      c2d.drawImage(img, 0, 0, size, size);
      return canvas.toDataURL('image/jpeg', 0.78);
    } catch (_) {
      return '';
    }
  }

  /**
   * Gather active global + character-scoped regex scripts from SillyTavern.
   */
  function collectActiveStRegexScripts(ctx) {
    const collected = [];
    try {
      const globalRegex = ctx.extensionSettings?.regex;
      if (Array.isArray(globalRegex)) {
        collected.push(...globalRegex.filter(r => r && !r.disabled));
      }
      const charObj = ctx.characters?.[ctx.characterId];
      const scopedRegex = charObj?.data?.extensions?.regex_scripts;
      if (Array.isArray(scopedRegex)) {
        collected.push(...scopedRegex.filter(r => r && !r.disabled));
      }
    } catch (e) {
      console.warn('[ST Vault] Read ST regex skipped:', e);
    }
    return collected;
  }

  /**
   * Build the structured .stbox archive package for selected floor range (1-indexed inclusive).
   */
  async function buildArchivePackage({ startFloor = null, endFloor = null } = {}) {
    const ctx = getCtx();
    if (!ctx || !Array.isArray(ctx.chat) || ctx.chat.length === 0) {
      throw new Error('当前没有可归档的聊天记录');
    }

    const cfg = getSettings();
    const total = ctx.chat.length;
    const fromIdx = startFloor ? Math.max(0, Number(startFloor) - 1) : 0;
    const toIdx = endFloor ? Math.min(total - 1, Number(endFloor) - 1) : total - 1;

    if (fromIdx > toIdx || fromIdx >= total) {
      throw new Error(`楼层范围无效（当前共 ${total} 楼）`);
    }

    const sliced = ctx.chat.slice(fromIdx, toIdx + 1);
    const charName = ctx.name2 || 'Character';
    const userName = ctx.name1 || 'User';
    const rangeTag = (fromIdx === 0 && toIdx === total - 1)
      ? `全篇 ${total} 楼`
      : `第 ${fromIdx + 1}~${toIdx + 1} 楼`;

    const charAvatar = cfg.includeAvatarThumb ? await captureCharacterAvatarThumb() : '';
    const snapshotRegex = cfg.includeRegexSnapshot ? collectActiveStRegexScripts(ctx) : [];

    const payload = {
      type: 'st_vault_package',
      version: 1,
      exportedAt: new Date().toISOString(),
      title: `${charName} · ${rangeTag} (${new Date().toLocaleDateString('zh-CN')})`,
      folder: cfg.defaultFolder || '酒馆归档',
      charName,
      userName,
      charAvatar,
      snapshotRegex,
      messages: sliced.map(m => ({
        name: m.name,
        is_user: Boolean(m.is_user),
        send_date: m.send_date || '',
        swipe_id: typeof m.swipe_id === 'number' ? m.swipe_id : 0,
        swipes: Array.isArray(m.swipes) && m.swipes.length > 0 ? m.swipes : [m.mes || ''],
        mes: m.mes || '',
        extra: m.extra && m.extra.reasoning ? { reasoning: m.extra.reasoning } : undefined,
      })),
    };

    return { payload, fromIdx, toIdx, ctx };
  }

  /**
   * Case B fallback: Download .stbox.json (or invoke Web Share API if requested).
   */
  function triggerFileDownload(payload) {
    const safeTitle = (payload.title || 'st-archive').replace(/[\\/:*?"<>|]/g, '_');
    const filename = `${safeTitle}.stbox.json`;
    const jsonStr = JSON.stringify(payload, null, 2);
    const blob = new Blob([jsonStr], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    }, 500);
  }

  async function maybeRemoveArchivedFloors(ctx, fromIdx, toIdx) {
    const cfg = getSettings();
    if (!cfg.deleteAfterPush) return;
    const count = toIdx - fromIdx + 1;
    const ok = window.confirm(`归档已成功！是否从当前酒馆对话中移除已归档的这 ${count} 层楼？`);
    if (!ok) return;

    ctx.chat.splice(fromIdx, count);
    if (typeof ctx.saveChat === 'function') await ctx.saveChat();
    if (typeof ctx.reloadCurrentChat === 'function') await ctx.reloadCurrentChat();
    notify('info', `已从酒馆当前对话清理 ${count} 层楼`);
  }

  /**
   * Main Action: Push directly to local Android App (Case A), with automatic Case B file fallback!
   */
  async function archiveChat({ forceFileDownload = false } = {}) {
    try {
      const startVal = document.getElementById('stv_start_floor')?.value;
      const endVal = document.getElementById('stv_end_floor')?.value;
      const { payload, fromIdx, toIdx, ctx } = await buildArchivePackage({
        startFloor: startVal ? Number(startVal) : null,
        endFloor: endVal ? Number(endVal) : null,
      });

      if (forceFileDownload) {
        triggerFileDownload(payload);
        notify('success', `已导出归档包（共 ${payload.messages.length} 楼）`);
        return;
      }

      const cfg = getSettings();
      const base = (cfg.endpoint || 'http://127.0.0.1:9527').replace(/\/+$/, '');

      try {
        const resp = await fetch(`${base}/api/import`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(payload),
        });
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        notify('success', `已直传归档箱 App！（共 ${payload.messages.length} 楼）`);
        await maybeRemoveArchivedFloors(ctx, fromIdx, toIdx);
      } catch (netErr) {
        console.warn('[ST Vault] Local App port unreachable, falling back to file download:', netErr);
        triggerFileDownload(payload);
        notify('warning', '未检测到本机归档箱接收端口，已自动为您导出 .stbox.json 归档文件');
      }
    } catch (err) {
      notify('error', err.message || '归档失败');
    }
  }

  function mountExtensionUi() {
    const container = document.getElementById('extensions_settings2') || document.getElementById('extensions_settings');
    if (!container || document.getElementById('st_vault_exporter_panel')) return;

    const cfg = getSettings();
    const wrapper = document.createElement('div');
    wrapper.id = 'st_vault_exporter_panel';
    wrapper.className = 'inline-drawer';
    wrapper.innerHTML = `
      <div class="inline-drawer-toggle inline-drawer-header">
        <b>酒馆归档箱联动 (ST Vault)</b>
        <div class="inline-drawer-icon fa-solid fa-circle-chevron-down down"></div>
      </div>
      <div class="inline-drawer-content">
        <div class="st-vault-ext-box">
          <label class="st-vault-status-line">本机 App 接收地址（情况 A）：</label>
          <div class="st-vault-ext-row">
            <input id="stv_endpoint" class="text_pole" type="text" value="${cfg.endpoint}" placeholder="http://127.0.0.1:9527" />
            <input id="stv_folder" class="text_pole" type="text" value="${cfg.defaultFolder}" placeholder="归入分类文件夹" />
          </div>

          <label class="st-vault-status-line">楼层区间（留空代表归档整段对话，从第 1 楼计）：</label>
          <div class="st-vault-ext-row">
            <input id="stv_start_floor" class="text_pole" type="number" min="1" placeholder="起始楼层 (如 1)" />
            <span>~</span>
            <input id="stv_end_floor" class="text_pole" type="number" min="1" placeholder="结束楼层 (留空至末尾)" />
          </div>

          <label class="checkbox_label">
            <input id="stv_inc_regex" type="checkbox" ${cfg.includeRegexSnapshot ? 'checked' : ''} />
            <span>随附当前生效的全局/角色正则快照</span>
          </label>
          <label class="checkbox_label">
            <input id="stv_inc_avatar" type="checkbox" ${cfg.includeAvatarThumb ? 'checked' : ''} />
            <span>打包角色头像缩略图（脱离酒馆不裂图）</span>
          </label>
          <label class="checkbox_label">
            <input id="stv_del_after" type="checkbox" ${cfg.deleteAfterPush ? 'checked' : ''} />
            <span>直传成功后询问是否从当前对话移除已归档楼层</span>
          </label>

          <div class="st-vault-btn-group">
            <div id="stv_btn_push" class="menu_button interactable">一键直传归档箱 App</div>
            <div id="stv_btn_download" class="menu_button interactable">仅导出 .stbox.json 文件</div>
          </div>
        </div>
      </div>
    `;
    container.appendChild(wrapper);

    wrapper.querySelector('#stv_endpoint').addEventListener('change', e => saveSettings({ endpoint: e.target.value.trim() }));
    wrapper.querySelector('#stv_folder').addEventListener('change', e => saveSettings({ defaultFolder: e.target.value.trim() }));
    wrapper.querySelector('#stv_inc_regex').addEventListener('change', e => saveSettings({ includeRegexSnapshot: e.target.checked }));
    wrapper.querySelector('#stv_inc_avatar').addEventListener('change', e => saveSettings({ includeAvatarThumb: e.target.checked }));
    wrapper.querySelector('#stv_del_after').addEventListener('change', e => saveSettings({ deleteAfterPush: e.target.checked }));

    wrapper.querySelector('#stv_btn_push').addEventListener('click', () => archiveChat({ forceFileDownload: false }));
    wrapper.querySelector('#stv_btn_download').addEventListener('click', () => archiveChat({ forceFileDownload: true }));

    // Add quick wand-menu shortcut next to chat input bar for easy mobile one-thumb tapping
    const wandMenu = document.getElementById('extensionsMenu');
    if (wandMenu && !document.getElementById('stv_wand_item')) {
      const item = document.createElement('div');
      item.id = 'stv_wand_item';
      item.className = 'list-group-item flex-container flexGap5 interactable';
      item.innerHTML = `<div class="fa-solid fa-box-archive extensionsMenuExtensionButton"></div><span>一键送入归档箱</span>`;
      item.addEventListener('click', () => archiveChat({ forceFileDownload: false }));
      wandMenu.appendChild(item);
    }
  }

  // Wait for SillyTavern UI ready
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => setTimeout(mountExtensionUi, 800));
  } else {
    setTimeout(mountExtensionUi, 800);
  }
})();
