// dsh-council — browser half: the inline council card and the settings card.
//
// 会诊不再挂右下角浮窗：每次 `council` 工具调用在会话流里渲染成一张卡片
// （与文件卡片同一条视觉语言），带发起时刻、实时状态/耗时/进度，展开可读
// 本轮每位专家的发言。数据来自宿主只读路由：
//   /dsh-council/live.json?session=<id>   进行中的会诊 + 最近会诊
//   /dsh-council/council.json?id=<id>     单场会诊快照（meta + 各轮发言）
window.__ModuleLoader__.load({
  id: 'dsh-council',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useEffect, useMemo, useState } = React;

    const POLL_MS = 1500;
    const MATCH_GAP_MS = 120000;
    const ASYNC_GRACE_MS = 15000;
    const TEXT_PREVIEW = 4000;
    const REASONING_PREVIEW = 2000;

    const STATUS = {
      pending: { icon: '⏳', label: '排队' },
      running: { icon: '🔄', label: '进行中' },
      done: { icon: '✅', label: '完成' },
      error: { icon: '❌', label: '失败' },
      skipped: { icon: '⏭️', label: '弃权' },
    };

    const ACTION_LABEL = {
      open: '开场',
      round: '新一轮',
      relay: '逐方传话',
      close: '闭会',
      show: '查看',
      doctors: '专家名单',
      config: '设置',
    };

    const CSS = [
      '.dshc-card{margin:4px 0;border:1px solid var(--dsw-alias-border-l2);border-radius:14px;background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-secondary);font-size:var(--dsh-content-font-size-secondary,12px);line-height:1.5;overflow:hidden}',
      '.dshc-card[data-state="running"]{border-color:var(--dsw-alias-state-business-primary)}',
      '.dshc-card[data-state="error"]{border-color:var(--dsw-alias-state-error-primary)}',
      '.dshc-head{display:flex;align-items:center;gap:10px;padding:9px 12px;cursor:pointer}',
      '.dshc-head:hover{background:var(--dsw-alias-interactive-bg-hover-solid)}',
      '.dshc-head:focus-visible{outline:2px solid var(--dsw-alias-state-business-primary);outline-offset:-2px}',
      '.dshc-tile{flex:none;width:28px;height:28px;border-radius:10px;display:flex;align-items:center;justify-content:center;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-primary);font-size:12px;font-weight:600}',
      '.dshc-main{flex:1 1 auto;min-width:0}',
      '.dshc-title{display:flex;align-items:baseline;gap:6px;min-width:0}',
      '.dshc-label{flex:none;color:var(--dsw-alias-label-secondary);font-size:12px}',
      '.dshc-topic{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-primary);font-size:calc(var(--dsh-content-font-size-secondary,12px) + 1px);font-weight:500}',
      '.dshc-meta{display:flex;align-items:center;gap:6px;margin-top:1px;color:var(--dsw-alias-label-tertiary);font-size:11px;min-width:0}',
      '.dshc-clock{flex:none;font-variant-numeric:tabular-nums}',
      '.dshc-docs{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.dshc-badge{flex:none;font-size:11px;white-space:nowrap}',
      '.dshc-badge[data-tone="run"]{color:var(--dsw-alias-state-business-primary)}',
      '.dshc-badge[data-tone="ok"]{color:var(--dsw-alias-state-success-primary)}',
      '.dshc-badge[data-tone="err"]{color:var(--dsw-alias-state-error-primary)}',
      '.dshc-badge[data-tone="idle"]{color:var(--dsw-alias-label-tertiary)}',
      '.dshc-chev{flex:none;width:12px;text-align:center;color:var(--dsw-alias-label-tertiary);font-size:10px}',
      '.dshc-bar{height:2px;background:var(--dsw-alias-border-l1)}',
      '.dshc-bar>i{display:block;height:100%;background:var(--dsw-alias-state-business-primary);transition:width .3s ease}',
      '.dshc-body{border-top:1px solid var(--dsw-alias-border-l2);padding:6px 12px 10px}',
      '.dshc-round{display:flex;align-items:center;gap:6px;padding:4px 0;color:var(--dsw-alias-label-tertiary);font-size:11px;font-variant-numeric:tabular-nums}',
      '.dshc-doc{border-top:1px solid var(--dsw-alias-border-l1)}',
      '.dshc-doc:first-of-type{border-top:0}',
      '.dshc-doc-head{display:flex;align-items:center;gap:8px;width:100%;padding:6px 0;background:transparent;border:0;color:inherit;font:inherit;text-align:left;cursor:pointer}',
      '.dshc-doc-head:hover .dshc-doc-name{text-decoration:underline}',
      '.dshc-doc-name{color:var(--dsw-alias-label-primary);font-size:12px;font-weight:500}',
      '.dshc-doc-role{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--dsw-alias-label-tertiary);font-size:11px}',
      '.dshc-doc-state{flex:none;font-size:11px}',
      '.dshc-doc-took{flex:none;margin-left:auto;color:var(--dsw-alias-label-tertiary);font-size:11px;font-variant-numeric:tabular-nums}',
      '.dshc-stmt{margin:0 0 8px;max-height:220px;overflow:auto;white-space:pre-wrap;word-break:break-word;background:var(--dsw-alias-bg-layer-3);border-radius:8px;padding:8px 10px;color:var(--dsw-alias-label-secondary);font-family:inherit;font-size:12px;line-height:1.55}',
      '.dshc-hint{padding:4px 0;color:var(--dsw-alias-label-tertiary);font-size:11px}',
      '.dshc-rounds{display:flex;flex-wrap:wrap;gap:4px;padding:6px 0 0}',
      '.dshc-round-chip{appearance:none;border:1px solid var(--dsw-alias-border-l2);background:transparent;color:var(--dsw-alias-label-secondary);border-radius:999px;padding:1px 8px;font:inherit;font-size:11px;cursor:pointer}',
      '.dshc-round-chip:hover{background:var(--dsw-alias-interactive-bg-hover-solid)}',
      '.dshc-round-chip[data-active]{border-color:var(--dsw-alias-state-business-primary);color:var(--dsw-alias-state-business-primary)}',
      '.dshc-doc-chev{flex:none;width:10px;text-align:center;color:var(--dsw-alias-label-tertiary);font-size:10px}',
      '.dshc-doc-body{display:flex;flex-direction:column;gap:6px;padding-bottom:6px}',
      '.dshc-doc-body .dshc-stmt{margin:0}',
      '.dshc-think-head{color:var(--dsw-alias-label-tertiary);font-size:11px;padding-bottom:2px}',
      '.dshc-stmt-think{color:var(--dsw-alias-label-tertiary);font-style:italic}',
      '.dshc-note{margin:6px 0 4px;padding:6px 8px;max-height:160px;overflow:auto;white-space:pre-wrap;word-break:break-word;border-left:2px solid var(--dsw-alias-border-l3);border-radius:6px;background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-secondary);font-family:inherit;font-size:11px}',
      '.dshc-more{appearance:none;border:0;background:transparent;padding:2px 0;color:var(--dsw-alias-state-business-primary);font:inherit;font-size:11px;cursor:pointer}',
      '.dshc-more:hover{text-decoration:underline}',
      '.dshc-foot{display:flex;align-items:center;gap:8px;margin-top:8px;padding-top:8px;border-top:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-tertiary);font-size:11px}',
      '.dshc-id{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-family:ui-monospace,SFMono-Regular,Menlo,monospace}',
      '.dshc-link{flex:none;margin-left:auto;color:var(--dsw-alias-state-business-primary);text-decoration:none}',
      '.dshc-link:hover{text-decoration:underline}',
      '.dshc-set{padding:4px 0}',
      '.dshc-setrow{display:flex;align-items:center;gap:10px;flex-wrap:wrap}',
      '.dshc-setrow label{color:var(--dsw-alias-label-primary);font-size:13px;min-width:120px}',
      '.dshc-setrow input{width:120px;height:32px;padding:0 10px;border-radius:8px;border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-3);color:var(--dsw-alias-label-primary);font:inherit}',
      '.dshc-setrow button{appearance:none;cursor:pointer;border:0;border-radius:8px;padding:6px 14px;background:var(--dsw-alias-label-primary);color:var(--dsw-alias-bg-layer-3);font:inherit;font-size:13px}',
      '.dshc-sethint{color:var(--dsw-alias-label-tertiary);font-size:12px;margin-top:6px}',
      '.dshc-setstatus{font-size:12px;margin-top:6px;color:var(--dsw-alias-label-secondary)}',
    ].join('');

    const pad2 = (value) => String(value).padStart(2, '0');

    /** 发起时刻：当天只给时分秒，跨天带上月-日。 */
    function clockOf(ms) {
      if (!ms || Number.isNaN(ms)) return '';
      const date = new Date(ms);
      const today = new Date();
      const sameDay = date.getFullYear() === today.getFullYear()
        && date.getMonth() === today.getMonth()
        && date.getDate() === today.getDate();
      const hms = `${pad2(date.getHours())}:${pad2(date.getMinutes())}:${pad2(date.getSeconds())}`;
      return sameDay ? hms : `${pad2(date.getMonth() + 1)}-${pad2(date.getDate())} ${hms}`;
    }

    /** 进行中的计时：1m05s / 42s。 */
    function elapsedText(ms) {
      const total = Math.max(0, Math.round(ms / 1000));
      const minutes = Math.floor(total / 60);
      return minutes > 0 ? `${minutes}m${pad2(total % 60)}s` : `${total}s`;
    }

    /** 单次耗时：45.5s。 */
    function tookText(ms) {
      return ms ? `${(ms / 1000).toFixed(1)}s` : '';
    }

    function toneOf(status) {
      if (status === 'error') return 'var(--dsw-alias-state-error-primary)';
      if (status === 'done') return 'var(--dsw-alias-state-success-primary)';
      if (status === 'running') return 'var(--dsw-alias-state-business-primary)';
      return 'var(--dsw-alias-label-tertiary)';
    }

    function argText(args, key) {
      try {
        return args && typeof args.text === 'function' ? (args.text(key) ?? '') : '';
      } catch {
        return '';
      }
    }

    function resultTextOf(block) {
      const parts = [];
      for (const part of (block && block.content) || []) {
        if (part && part.type === 'text' && typeof part.text === 'string') parts.push(part.text);
      }
      return parts.join('\n');
    }

    /**
     * 兜底：工具结果本身就是一份文字 transcript（`── 第 N 轮 ──` + `【专家】`），
     * 宿主快照路由不可用时直接解析它，保证细节仍然可读。
     */
    function parseTranscript(text) {
      const rounds = [];
      let round = null;
      let doctor = null;
      for (const line of String(text || '').split('\n')) {
        const roundHead = /^──\s*第\s*(\d+)\s*轮\s*──\s*$/u.exec(line);
        if (roundHead) {
          round = { round: Number(roundHead[1]), startedAt: '', finishedAt: '', messages: [] };
          rounds.push(round);
          doctor = null;
          continue;
        }
        if (/^──\s*说明\s*──\s*$/u.test(line)) {
          // 结果尾部的主持人说明不属于任何一位专家，遇到就封口。
          doctor = null;
          round = null;
          continue;
        }
        const docHead = /^【([^】]+)】\s*$/u.exec(line);
        if (docHead && round) {
          const parts = docHead[1].split('·').map((part) => part.trim());
          doctor = {
            name: parts[0] || '',
            role: '',
            status: parts.includes('弃权') ? 'skipped' : 'done',
            durationMs: 0,
            text: '',
          };
          round.messages.push(doctor);
          continue;
        }
        if (doctor) doctor.text += (doctor.text ? '\n' : '') + line;
      }
      for (const item of rounds) {
        for (const message of item.messages) {
          message.text = message.text.trim();
          if (message.text.startsWith('⚠️')) {
            message.status = 'error';
            message.error = message.text.replace(/^⚠️\s*/u, '');
            message.text = '';
          }
        }
      }
      return rounds;
    }

    /** 工具结果尾部的主持人说明（formatResult 用【说明】隔开）。 */
    function noteOf(text) {
      const marker = '\n── 说明 ──\n';
      const index = String(text || '').indexOf(marker);
      return index < 0 ? '' : String(text).slice(index + marker.length).trim();
    }

    /** 从工具调用（三个阶段都可用）读出动作、议题、会诊 id 与发起时刻。 */
    function readCall(phase, block) {
      const name = phase === 'result' ? ((block.call && block.call.name) || 'council') : (block.name || 'council');
      const args = block.args;
      const text = phase === 'result' ? resultTextOf(block) : '';
      // 结果首行：会诊 <id> · <action> · 第 N 轮 · <status>
      const head = /^会诊\s+(\S+)\s+·\s*([a-z]+)\s+·\s*第\s*(\d+)\s*轮\s+·\s*(\S+)/mu.exec(text);
      const time = phase === 'result' ? (block.callTime || block.time) : block.time;
      return {
        name,
        action: argText(args, 'action').trim(),
        topic: argText(args, 'topic').trim(),
        id: argText(args, 'id') || (head ? head[1] : ''),
        round: head ? Number(head[3]) : 0,
        status: head ? head[4] : '',
        text,
        time: time || 0,
        isError: phase === 'result' && block.isError === true,
      };
    }

    /** 轮询本会话的会诊进程；卡片拿到一次数据且会诊已结束就停止。 */
    function useLiveFeed(sessionId, enabled) {
      const [data, setData] = useState(null);
      const [stopped, setStopped] = useState(false);
      useEffect(() => {
        if (!enabled || !sessionId || stopped) return undefined;
        let alive = true;
        let failures = 0;
        let seq = 0;
        const tick = async () => {
          const mine = (seq += 1);
          try {
            const res = await fetch(`/dsh-council/live.json?session=${encodeURIComponent(sessionId)}`, { cache: 'no-store' });
            if (!res.ok) {
              failures += 1;
              if (alive && failures >= 5) setStopped(true);
              return;
            }
            failures = 0;
            const next = await res.json();
            // 慢响应晚到时不覆盖新数据。
            if (alive && mine === seq) setData(next);
          } catch {
            failures += 1;
            if (alive && failures >= 5) setStopped(true);
          }
        };
        tick();
        const timer = setInterval(tick, POLL_MS);
        return () => {
          alive = false;
          clearInterval(timer);
        };
      }, [sessionId, enabled, stopped]);
      return data;
    }

    /** 单场会诊快照：展开或调用结束时读一次，轮次变化时刷新。 */
    function useCouncilSnapshot(id, enabled, revision, round) {
      const [state, setState] = useState(null);
      useEffect(() => {
        if (!enabled || !id) return undefined;
        let alive = true;
        (async () => {
          try {
            const suffix = round > 0 ? `&round=${round}` : '';
            const res = await fetch(`/dsh-council/council.json?id=${encodeURIComponent(id)}${suffix}`, { cache: 'no-store' });
            if (!alive) return;
            if (!res.ok) {
              setState({ id, round, data: null, failed: true });
              return;
            }
            const next = await res.json();
            if (!alive) return;
            if (next && next.ok !== false) setState({ id, round, data: next, failed: false });
            else setState({ id, round, data: null, failed: true });
          } catch {
            if (alive) setState({ id, round, data: null, failed: true });
          }
        })();
        return () => {
          alive = false;
        };
      }, [id, enabled, revision, round]);
      if (!enabled || !id) return { data: null, loading: false, failed: false };
      // 只有属于当前 id + 轮次的快照才算数，切轮时不会拿上一轮数据充数。
      if (state && state.id === id && state.round === round) {
        return { data: state.data, loading: false, failed: state.failed };
      }
      return { data: null, loading: true, failed: false };
    }

    /** 进行中每秒重绘，让耗时与进度条自己走。 */
    function useNow(active) {
      const [now, setNow] = useState(() => Date.now());
      useEffect(() => {
        if (!active) return undefined;
        const timer = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(timer);
      }, [active]);
      return now;
    }

    function matchLive(feed, sessionId, id, topic, time) {
      const list = feed && Array.isArray(feed.live) ? feed.live : [];
      if (id) {
        const hit = list.find((meeting) => meeting.id === id);
        if (hit) return hit;
      }
      if (topic) {
        const hits = list.filter((meeting) => (!sessionId || meeting.sessionId === sessionId) && meeting.topic === topic);
        // 同议题可能连开几场：取发起时刻最接近这次调用的那场；离得太远的不认领。
        const scored = hits
          .map((meeting) => ({ meeting, gap: Math.abs((Date.parse(meeting.startedAt) || 0) - (time || 0)) }))
          .sort((left, right) => left.gap - right.gap);
        if (scored.length > 0 && scored[0].gap < MATCH_GAP_MS) return scored[0].meeting;
      }
      return null;
    }

    function matchRecent(feed, id) {
      const list = feed && Array.isArray(feed.recent) ? feed.recent : [];
      return id ? list.find((row) => row.id === id) ?? null : null;
    }

    function toRow(item) {
      return {
        name: item.name || '',
        role: item.role || '',
        status: item.status || (item.error ? 'error' : item.skipped ? 'skipped' : 'done'),
        durationMs: item.durationMs || 0,
        error: item.error || '',
        reasoning: item.reasoning || '',
        reasoningTruncated: item.reasoningTruncated === true,
        text: item.text || '',
        textTruncated: item.textTruncated === true,
      };
    }

    function CouncilCard(props) {
      const { phase, block, sessionId } = props;
      const call = useMemo(() => readCall(phase, block), [phase, block]);
      const [open, setOpen] = useState(false);
      const [openDoc, setOpenDoc] = useState('');
      const [watch, setWatch] = useState(true);
      const [viewRound, setViewRound] = useState(0);

      const feed = useLiveFeed(sessionId, watch);
      const live = matchLive(feed, sessionId, call.id, call.topic, call.time);
      const recent = matchRecent(feed, call.id);
      // 运行中的 open 还没有结果，id 只能从 live 记录里拿，否则详情入口是空的。
      const councilId = call.id || (live && live.id) || '';
      const liveStartedMs = live && live.startedAt ? Date.parse(live.startedAt) : 0;
      // 只有 live 的轮次和这张卡片自己的轮次一致时才认领它的进度；
      // 调用还没结果时（call.round 未知）还要求 live 正在跑且开始时间不早于这次调用，
      // 否则新一轮卡片会把上一轮 linger 中的 live 当成自己的。
      const liveOwn = Boolean(live && (call.round
        ? live.round === call.round
        : (live.phase === 'running' && call.time > 0 && liveStartedMs >= call.time - 1000)));
      const liveActive = liveOwn ? live : null;
      const roundNo = call.round || (liveActive && liveActive.round) || (call.action === 'open' ? 1 : 0);
      // viewRound = 0 表示跟随这次调用自己的轮次；点轮次标签后看指定那一轮。
      const viewNo = viewRound || roundNo;
      const revision = liveActive ? `${liveActive.phase}:${liveActive.round}` : (recent ? `recent:${recent.rounds}` : '');
      const snapshotInfo = useCouncilSnapshot(
        councilId,
        Boolean(councilId) && (open || phase === 'result'),
        revision,
        viewNo,
      );
      const snapshot = snapshotInfo.data;
      const snapshotLoading = snapshotInfo.loading;
      const snapshotFailed = snapshotInfo.failed;
      const running = phase === 'preparing' || phase === 'start' || Boolean(liveActive && liveActive.phase === 'running');
      const now = useNow(running);

      const liveDoctors = liveActive && Array.isArray(liveActive.doctors) ? liveActive.doctors : [];
      const parsedRounds = useMemo(() => parseTranscript(call.text), [call.text]);
      const rounds = snapshot && Array.isArray(snapshot.rounds) && snapshot.rounds.length > 0
        ? snapshot.rounds
        : (snapshotFailed ? parsedRounds : []);
      const shownRound = rounds.find((round) => round.round === viewNo) || null;
      const viewingLive = running && viewNo === roundNo;
      const rows = viewingLive
        ? liveDoctors.map(toRow)
        : shownRound && Array.isArray(shownRound.messages) && shownRound.messages.length > 0
          ? shownRound.messages.map(toRow)
          : (viewNo === roundNo ? liveDoctors.map(toRow) : []);
      // 可切换的轮次：快照索引 + 结果文本里解析出的轮次 + 正在跑的那轮。
      const roundSet = new Set();
      for (const item of (snapshot && snapshot.roundSummaries) || []) if (item && item.round > 0) roundSet.add(item.round);
      for (const item of parsedRounds) if (item.round > 0) roundSet.add(item.round);
      if (liveActive && liveActive.round) roundSet.add(liveActive.round);
      if (roundNo) roundSet.add(roundNo);
      if (viewRound) roundSet.add(viewRound);
      const roundList = [...roundSet].sort((a, b) => a - b);
      const total = rows.length;
      const done = rows.filter((row) => row.status === 'done' || row.status === 'error' || row.status === 'skipped').length;
      const startedMs = liveActive && liveActive.startedAt ? Date.parse(liveActive.startedAt) : call.time;
      // 结束态用这次工具调用的真实时长（callTime → time），比「最慢医生」更贴近「这次调用花了多久」。
      const callMs = phase === 'result' && block.callTime && block.time >= block.callTime ? block.time - block.callTime : 0;
      const slowestMs = Math.max(0, ...rows.map((row) => row.durationMs || 0));
      const elapsedMs = running ? Math.max(0, now - (startedMs || now)) : Math.max(callMs, slowestMs);
      // async 调用会立刻返回：callMs 很小且没有发言，这时不能说「完成」，只能说「已提交」。
      const asyncLike = phase === 'result' && !call.isError && callMs > 0 && callMs < 1000 && slowestMs === 0;
      const percent = running && total > 0 ? Math.round((done / total) * 100) : 0;

      // 调用已结束、且进程里也不再有这场会诊时，停掉轮询。
      useEffect(() => {
        if (!watch || phase !== 'result' || feed === null) return;
        if (liveActive) {
          if (liveActive.phase === 'running') return;
          setWatch(false);
          return;
        }
        // async 调用返回时后台的 LIVE 记录可能还没建立，宽限一段时间再收手。
        if (asyncLike && Date.now() - (call.time || 0) < ASYNC_GRACE_MS) return;
        setWatch(false);
      }, [watch, phase, feed, liveActive, asyncLike, call.time]);

      const topic = call.topic || (live && live.topic) || (snapshot && snapshot.topic) || councilId;
      const label = call.action === 'round' || call.action === 'relay'
        ? `多方会诊 · 第 ${roundNo || '?'} 轮${call.action === 'relay' ? ' · 传话' : ''}`
        : call.action === 'open'
          ? '多方会诊 · 开场'
          : call.action === 'close'
            ? '多方会诊 · 闭会'
            : call.action === 'show'
              ? '多方会诊 · 查看'
              : call.action === 'doctors'
                ? '多方会诊 · 专家名单'
                : call.action === 'config'
                  ? '多方会诊 · 设置'
                  : '多方会诊';

      const showBadge = ['open', 'round', 'relay', 'close'].includes(call.action) || !call.action;
      const liveFailed = Boolean(liveActive && liveActive.phase === 'error');
      const badge = phase === 'preparing'
        ? { tone: 'idle', text: '准备中' }
        : call.isError || liveFailed
          ? { tone: 'err', text: '失败' }
          : running
            ? { tone: 'run', text: total > 0 ? `进行中 ${done}/${total} · ${elapsedText(elapsedMs)}` : `进行中 · ${elapsedText(elapsedMs)}` }
            : call.status === 'closed' || (snapshot && snapshot.status === 'closed')
              ? { tone: 'ok', text: '已闭会' }
              : asyncLike
                ? { tone: 'run', text: '已提交 · 后台进行' }
                : { tone: 'ok', text: elapsedMs > 0 ? `完成 · ${tookText(elapsedMs)}` : '完成' };

      const chips = rows
        .map((row) => {
          const status = STATUS[row.status] ?? { icon: '•', label: row.status };
          return `${row.name} ${status.icon}${row.durationMs ? ` ${tookText(row.durationMs)}` : ''}`;
        })
        .join(' · ');

      const toggle = () => setOpen((value) => !value);

      const doctorRow = (row, index) => {
        const status = STATUS[row.status] ?? { icon: '•', label: String(row.status ?? '') };
        const expanded = openDoc === row.name;
        const bodyId = `${props.callId || 'council'}-doc-${index}`;
        const blocks = [];
        if (row.error) {
          blocks.push(h('pre', { className: 'dshc-stmt', key: 'err' }, `⚠️ ${row.error}`));
        }
        if (row.text) {
          blocks.push(h('pre', {
            className: 'dshc-stmt',
            key: 'text',
            tabIndex: 0,
            role: 'region',
            'aria-label': `${row.name} 的发言`,
          }, `${row.text}${row.textTruncated ? '\n…（已截断，完整发言见会诊页）' : ''}`));
        }
        if (row.reasoning) {
          blocks.push(h('div', { className: 'dshc-think', key: 'think' },
            h('div', { className: 'dshc-think-head' }, '思考流'),
            h('pre', {
              className: 'dshc-stmt dshc-stmt-think',
              tabIndex: 0,
              role: 'region',
              'aria-label': `${row.name} 的思考流`,
            }, `${row.reasoning.slice(-REASONING_PREVIEW)}${row.reasoning.length > REASONING_PREVIEW || row.reasoningTruncated ? '\n…（仅显示末尾 2000 字，完整见会诊页）' : ''}`),
          ));
        }
        if (blocks.length === 0) {
          blocks.push(h('pre', { className: 'dshc-stmt', key: 'empty' },
            row.status === 'running' ? '（思考流未提供；完成后这里显示本轮发言）' : '（无发言）'));
        }
        return h(
          'div',
          { className: 'dshc-doc', key: `doc:${row.name}` },
          h(
            'button',
            {
              type: 'button',
              className: 'dshc-doc-head',
              'aria-expanded': expanded,
              'aria-controls': expanded ? bodyId : undefined,
              onClick: () => setOpenDoc(expanded ? '' : row.name),
            },
            h('span', { className: 'dshc-doc-name' }, row.name),
            row.role ? h('span', { className: 'dshc-doc-role' }, row.role) : null,
            h('span', { className: 'dshc-doc-state', style: { color: toneOf(row.status) } }, `${status.icon} ${status.label}`),
            h('span', { className: 'dshc-doc-took' }, row.durationMs ? tookText(row.durationMs) : (row.status === 'running' ? '…' : '')),
            h('span', { className: 'dshc-doc-chev', 'aria-hidden': 'true' }, expanded ? '▾' : '▸'),
          ),
          expanded ? h('div', { className: 'dshc-doc-body', id: bodyId }, blocks) : null,
        );
      };

      // 原文块：失败与 show/doctors/config 都直接摊开工具输出，别让错误信息消失。
      const rawBlock = (text, key) => {
        const long = text.length > TEXT_PREVIEW;
        const expanded = openDoc === '__raw__';
        return h(
          'div',
          { key },
          h('pre', { className: 'dshc-stmt', tabIndex: 0, role: 'region', 'aria-label': '工具输出' }, text ? (long && !expanded ? `${text.slice(0, TEXT_PREVIEW)}\n…` : text) : '（无输出）'),
          long
            ? h('button', { type: 'button', className: 'dshc-more', onClick: () => setOpenDoc(expanded ? '' : '__raw__') }, expanded ? '收起' : `展开全文（${text.length} 字）`)
            : null,
        );
      };

      const note = noteOf(call.text);
      const body = [];
      if (call.isError) {
        body.push(rawBlock(call.text || '（工具没有返回错误详情）', 'error'));
      } else if (call.action === 'show' || call.action === 'doctors' || call.action === 'config') {
        // 这些动作没有医生进程，展开就是工具输出本身。
        body.push(rawBlock(call.text || '', 'raw'));
      } else {
        if (liveFailed && liveActive && liveActive.error) {
          body.push(h('pre', { className: 'dshc-stmt', key: 'live-error' }, `⚠️ ${liveActive.error}`));
        }
        if (roundList.length > 1) {
          body.push(
            h('div', { className: 'dshc-rounds', key: 'rounds', role: 'group', 'aria-label': '切换轮次' },
              roundList.map((n) => h('button', {
                type: 'button',
                key: `r${n}`,
                'aria-pressed': n === viewNo,
                className: 'dshc-round-chip',
                'data-active': n === viewNo ? 'true' : undefined,
                onClick: () => setViewRound(n === roundNo ? 0 : n),
              }, `第 ${n} 轮`)),
            ),
          );
        }
        if (rows.length === 0) {
          body.push(h('div', { className: 'dshc-hint', key: 'hint' }, snapshotLoading ? '加载中…' : (viewingLive ? '等待专家启动…' : '暂无发言')));
        }
        const roundStart = (shownRound && shownRound.startedAt) || (viewingLive && liveActive && liveActive.startedAt) || '';
        const roundEnd = (shownRound && shownRound.finishedAt) || '';
        body.push(
          h('div', { className: 'dshc-round', key: 'round' },
            `第 ${viewNo || '?'} 轮`,
            roundStart ? ` · ${clockOf(Date.parse(roundStart))}` : '',
            roundEnd ? ` → ${clockOf(Date.parse(roundEnd))}` : (viewingLive ? ' → 进行中' : ''),
            shownRound && shownRound.relayedFrom ? ` · 转发自 ${shownRound.relayedFrom}` : '',
          ),
        );
        if (note) body.push(h('pre', { className: 'dshc-note', key: 'note', title: note }, note));
        rows.forEach((row, index) => body.push(doctorRow(row, index)));
        body.push(
          h('div', { className: 'dshc-foot', key: 'foot' },
            h('span', { className: 'dshc-id', title: councilId }, councilId ? `会诊 ${councilId}` : '会诊 id 未定'),
            councilId
              ? h('a', {
                className: 'dshc-link',
                href: `/dsh-council/council?id=${encodeURIComponent(councilId)}`,
                target: '_blank',
                rel: 'noreferrer',
              }, '完整会诊页 ↗')
              : null,
          ),
        );
      }

      return h(
        'div',
        {
          className: 'dshc-card',
          'data-state': running ? 'running' : (call.isError || liveFailed ? 'error' : 'idle'),
          'data-council-card': councilId || undefined,
        },
        h(
          'div',
          {
            className: 'dshc-head',
            role: 'button',
            tabIndex: 0,
            'aria-expanded': open,
            onClick: toggle,
            onKeyDown: (event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                toggle();
              }
            },
          },
          h('span', { className: 'dshc-tile', 'aria-hidden': 'true' }, '会'),
          h(
            'div',
            { className: 'dshc-main' },
            h(
              'div',
              { className: 'dshc-title' },
              h('span', { className: 'dshc-label' }, label),
              topic ? h('span', { className: 'dshc-topic', title: topic }, topic) : null,
            ),
            h(
              'div',
              { className: 'dshc-meta' },
              h('span', { className: 'dshc-clock' }, clockOf(call.time) || '—'),
              h('span', { 'aria-hidden': 'true' }, '·'),
              h('span', { className: 'dshc-docs', title: chips || undefined }, chips || ACTION_LABEL[call.action] || councilId),
            ),
          ),
          showBadge ? h('span', { className: 'dshc-badge', 'data-tone': badge.tone }, badge.text) : null,
          h('span', { className: 'dshc-chev', 'aria-hidden': 'true' }, open ? '▴' : '▾'),
        ),
        running && total > 0 ? h('div', { className: 'dshc-bar' }, h('i', { style: { width: `${percent}%` } })) : null,
        open ? h('div', { className: 'dshc-body' }, body) : null,
      );
    }

    function SettingsForm() {
      const [maxRounds, setMaxRounds] = useState('');
      const [statementChars, setStatementChars] = useState('');
      const [historyBudget, setHistoryBudget] = useState('');
      const [councilDirInput, setCouncilDirInput] = useState('');
      const [chairInput, setChairInput] = useState('main');
      const [injectUtterances, setInjectUtterances] = useState(false);
      const [status, setStatus] = useState('');
      useEffect(() => {
        let alive = true;
        fetch('/dsh-council/config', { cache: 'no-store' })
          .then((res) => res.json())
          .then((data) => {
            if (!alive) return;
            setMaxRounds(String(data.maxRounds));
            setStatementChars(String(data.maxStatementChars));
            setHistoryBudget(String(data.historyBudget));
            setCouncilDirInput(String(data.councilDir));
            setChairInput(String(data.chair || 'main'));
            setInjectUtterances(Boolean(data.injectUtterances));
          })
          .catch(() => {
            if (alive) setStatus('读取配置失败');
          });
        return () => {
          alive = false;
        };
      }, []);
      const save = async () => {
        const rounds = Number(maxRounds);
        const statement = Number(statementChars);
        const budget = Number(historyBudget);
        if (!Number.isInteger(rounds) || (rounds !== -1 && rounds < 1)) {
          setStatus('轮次上限需为 -1（无限）或 ≥1 的整数');
          return;
        }
        if (!Number.isInteger(statement) || statement < 100) {
          setStatus('单条发言上限需为 ≥100 的整数');
          return;
        }
        if (!Number.isInteger(budget) || budget < 1000) {
          setStatus('历史总预算需为 ≥1000 的整数');
          return;
        }
        if (typeof councilDirInput !== 'string' || councilDirInput.trim().length === 0) {
          setStatus('会诊目录不能为空');
          return;
        }
        setStatus('保存中…');
        try {
          const res = await fetch('/dsh-council/config', {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
              maxRounds: rounds,
              maxStatementChars: statement,
              historyBudget: budget,
              councilDir: councilDirInput.trim(),
              chair: chairInput.trim() || 'main',
              injectUtterances,
            }),
          });
          const data = await res.json();
          setStatus(data.ok ? '已保存' : data.error || '保存失败');
        } catch {
          setStatus('保存失败');
        }
      };
      const row = (label, value, onChange, placeholder) =>
        h(
          'div',
          { className: 'dshc-setrow' },
          h('label', {}, label),
          h('input', { type: 'number', value, placeholder, onChange: (event) => onChange(event.target.value) }),
        );
      return h(
        'div',
        { className: 'dshc-set' },
        row('会诊轮次上限', maxRounds, setMaxRounds, '-1 = 无限'),
        row('单条发言上限（字）', statementChars, setStatementChars, '默认 8000'),
        row('历史总预算（字）', historyBudget, setHistoryBudget, '默认 60000'),
        h(
          'div',
          { className: 'dshc-setrow' },
          h('label', {}, '主持人（main / none / 专家名）'),
          h('input', {
            type: 'text',
            value: chairInput,
            placeholder: 'main',
            style: { width: 220 },
            onChange: (event) => setChairInput(event.target.value),
          }),
        ),
        h(
          'div',
          { className: 'dshc-setrow' },
          h('label', {}, '会诊目录'),
          h('input', {
            type: 'text',
            value: councilDirInput,
            placeholder: '~/.dsh/council',
            style: { width: 220 },
            onChange: (event) => setCouncilDirInput(event.target.value),
          }),
        ),
        h(
          'div',
          { className: 'dshc-setrow' },
          h('label', {}, '发言注入会话上下文'),
          h('input', {
            type: 'checkbox',
            checked: injectUtterances,
            onChange: (event) => setInjectUtterances(event.target.checked),
          }),
          h('span', { className: 'dshc-sethint', style: { marginTop: 0 } }, '默认关；开启后每条发言会写入会话上下文'),
        ),
        h(
          'div',
          { className: 'dshc-setrow' },
          h('span', { style: { flex: 1 } }),
          h('button', { onClick: save }, '保存'),
        ),
        h(
          'div',
          { className: 'dshc-sethint' },
          '轮次上限 -1 表示无限；单条发言上限与历史总预算控制分发给医生的发言包大小（超出的更早轮次会标注省略）。修改后立即生效，无需重启。',
        ),
        status ? h('div', { className: 'dshc-setstatus' }, status) : null,
      );
    }

    /** 插件详情页的「会诊设置」卡片：摘要分支不跑 hooks，所以表单单独成组件。 */
    function SettingsCard(props) {
      if (props && props.view === 'summary') {
        return '会诊轮次上限、发言预算、会诊目录与发言注入。';
      }
      return h(SettingsForm, null);
    }

    const plugin = {
      name: 'dsh-council',
      inject: ['slots'],
      apply(ctx) {
        const slots = typeof ctx.get === 'function' ? ctx.get('slots') : undefined;
        if (!slots) {
          console.warn('[dsh-council] slots service unavailable; UI not registered');
          return;
        }
        const style = document.createElement('style');
        style.dataset.plugin = 'dsh-council';
        style.textContent = CSS;
        document.head.appendChild(style);
        ctx.effect(() => () => style.remove());
        try {
          // 会话内嵌卡片：key 必须与工具名一致，否则永远不渲染。
          ctx.slots.inject('tool.call.toolview', () =>
            slots.register({
              name: 'tool.call.toolview',
              key: 'council',
              id: 'dsh-council-card',
              order: 20,
            }, CouncilCard),
          );
        } catch (error) {
          console.warn('[dsh-council] tool.call.toolview registration failed', error);
        }
        try {
          // The bundle detail page renders plugins.bundle.config filtered by the
          // package name, so the key must stay the bundle name (dsh-council).
          ctx.slots.inject('plugins.bundle.config', () =>
            slots.register({
              name: 'plugins.bundle.config',
              key: 'dsh-council',
              id: 'dsh-council-config',
              label: () => '会诊设置',
            }, SettingsCard),
          );
        } catch (error) {
          console.warn('[dsh-council] plugins.bundle.config registration failed', error);
        }
      },
    };
    return plugin;
  },
});
