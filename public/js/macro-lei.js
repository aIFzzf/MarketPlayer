(function () {
  'use strict';

  const CATEGORIES = [
    { id: 'labor', icon: '👷', label: '劳动力', title: '劳动力市场（Labor Market）', desc: '就业与工时是经济拐点最敏感的先行与同步锚' },
    { id: 'consumption', icon: '🛒', label: '消费与预期', title: '消费与经济预期（Consumption & Expectations）', desc: '占美国 GDP 约 70%，决定需求韧性与盈利前景' },
    { id: 'investment', icon: '🏗️', label: '投资与信贷', title: '投资、地产与信贷（Investment & Credit）', desc: '资本开支、制造业新订单、地产开工与金融条件' },
    { id: 'market', icon: '📈', label: '利差与股市', title: '利率预期与权益市场（Rates & Equities）', desc: '收益率曲线定价未来政策路径，股市领先基本面 3–6 个月' },
  ];

  function esc(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function statusColor(status) {
    return status === 'pos' ? '#38d39f' : status === 'neg' ? '#ff6b7d' : '#f5b942';
  }

  function sparkSvg(series, status) {
    const ptsArr = Array.isArray(series) && series.length ? series : [0, 0];
    const min = Math.min(...ptsArr);
    const max = Math.max(...ptsArr);
    const span = max - min || 1;
    const denom = Math.max(1, ptsArr.length - 1);
    const pts = ptsArr
      .map((v, i) => `${((i / denom) * 106 + 3).toFixed(1)},${(30 - ((v - min) / span) * 24).toFixed(1)}`)
      .join(' ');
    return `<svg class="lei-sparkline" viewBox="0 0 112 34" aria-hidden="true"><polyline points="${pts}" fill="none" stroke="${statusColor(status)}" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  }

  function renderDotPlotSvg(svg, tooltip, dotPlot, key) {
    const d = dotPlot[key] || dotPlot.latest;
    if (!d) return;
    const allRates = [...d.dots.flat(), ...d.medians, dotPlot.currentFedFunds].filter(Number.isFinite);
    const minY = Math.min(2.0, Math.floor((Math.min(...allRates) - 0.25) * 2) / 2);
    const maxY = Math.max(4.5, Math.ceil((Math.max(...allRates) + 0.25) * 2) / 2);
    const toY = v => 230 - ((v - minY) / (maxY - minY || 1)) * 195;
    const xs = [110, 250, 390, 535];
    let html = '';

    for (let r = minY; r <= maxY + 0.001; r += 0.5) {
      const y = toY(r);
      html += `<line x1="48" y1="${y.toFixed(1)}" x2="615" y2="${y.toFixed(1)}" stroke="#1b2840" stroke-width="1"/>`;
      html += `<text x="40" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="#7c8fa9" font-size="10.5">${r.toFixed(1)}%</text>`;
    }

    const curRate = Number(dotPlot.currentFedFunds);
    if (Number.isFinite(curRate)) {
      const curY = toY(curRate);
      html += `<line x1="48" y1="${curY.toFixed(1)}" x2="615" y2="${curY.toFixed(1)}" stroke="#38d39f" stroke-dasharray="4 4" stroke-width="1.3" opacity="0.8"/>`;
      html += `<text x="612" y="${(curY - 5).toFixed(1)}" text-anchor="end" fill="#38d39f" font-size="10">当前 ${curRate.toFixed(2)}%</text>`;
    }

    const medPts = d.medians.map((m, i) => `${xs[i]},${toY(m).toFixed(1)}`).join(' ');
    html += `<polyline points="${medPts}" fill="none" stroke="#f5b942" stroke-width="2" stroke-dasharray="3 2"/>`;

    d.dots.forEach((arr, colIdx) => {
      const counts = {};
      arr.forEach(v => { counts[v] = (counts[v] || 0) + 1; });
      const cx = xs[colIdx];
      html += `<text x="${cx}" y="255" text-anchor="middle" fill="#b7c7de" font-size="12" font-weight="600">${esc(d.years[colIdx])}</text>`;
      Object.entries(counts).forEach(([rateStr, cnt]) => {
        const rate = Number(rateStr);
        const y = toY(rate);
        const spacing = 10;
        const startX = cx - ((cnt - 1) * spacing) / 2;
        for (let k = 0; k < cnt; k++) {
          const x = startX + k * spacing;
          html += `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="3.8" fill="#5b9bff" stroke="#0c1320" stroke-width="1" data-year="${esc(d.years[colIdx])}" data-rate="${rate.toFixed(3)}" data-cnt="${cnt}" style="cursor:pointer"/>`;
        }
      });
      const my = toY(d.medians[colIdx]);
      html += `<rect x="${cx - 5}" y="${(my - 5).toFixed(1)}" width="10" height="10" rx="2" fill="#f5b942" stroke="#0c1320" stroke-width="1.5"/>`;
    });

    svg.innerHTML = html;
    svg.querySelectorAll('circle').forEach(circle => {
      circle.addEventListener('mouseenter', () => {
        const year = circle.dataset.year;
        const idx = d.years.indexOf(year);
        const medianText = idx >= 0 ? d.medians[idx].toFixed(3) + '%' : '—';
        tooltip.textContent = `${year} 年：${circle.dataset.cnt} 位委员预期利率落在 ${circle.dataset.rate}%（该年中位数 ${medianText}）`;
      });
    });
  }

  function renderSpreadSvg(svg, spreadSeries, range) {
    const rows = spreadSeries[range] || spreadSeries['3y'] || [];
    if (!rows.length) {
      svg.innerHTML = '<text x="280" y="135" text-anchor="middle" fill="#8a9bb5" font-size="12">暂无利差数据</text>';
      return;
    }
    const n = rows.length;
    const xStep = 480 / Math.max(1, n - 1);
    const toX = i => 52 + i * xStep;
    const maxRate = Math.max(6.0, Math.ceil(Math.max(...rows.flatMap(r => [r.t10, r.ff]))));
    const toRateY = v => 155 - (v / maxRate) * 135;
    const zeroSpreadY = 215;
    const maxAbsSpread = Math.max(2.0, ...rows.map(r => Math.abs(r.spread)));
    const toSpreadH = s => (s / maxAbsSpread) * 38;

    let html = '';
    [0, 2, 4, 6].forEach(r => {
      if (r > maxRate) return;
      const y = toRateY(r);
      html += `<line x1="48" y1="${y.toFixed(1)}" x2="545" y2="${y.toFixed(1)}" stroke="#1b2840" stroke-width="1"/>`;
      html += `<text x="40" y="${(y + 4).toFixed(1)}" text-anchor="end" fill="#7c8fa9" font-size="10">${r}%</text>`;
    });
    html += `<line x1="48" y1="${zeroSpreadY}" x2="545" y2="${zeroSpreadY}" stroke="#334766" stroke-dasharray="3 3" stroke-width="1"/>`;
    html += `<text x="40" y="${zeroSpreadY + 3}" text-anchor="end" fill="#7c8fa9" font-size="9.5">0bp</text>`;

    const barW = Math.max(8, Math.min(18, Math.floor(340 / Math.max(1, n))));
    rows.forEach((row, i) => {
      const sp = Number(row.spread);
      const h = Math.abs(toSpreadH(sp));
      const y = sp >= 0 ? zeroSpreadY - h : zeroSpreadY;
      const color = sp >= 0 ? 'rgba(56, 211, 159, 0.55)' : 'rgba(255, 107, 125, 0.65)';
      const cx = toX(i);
      html += `<rect x="${(cx - barW / 2).toFixed(1)}" y="${y.toFixed(1)}" width="${barW}" height="${Math.max(2, h).toFixed(1)}" rx="2" fill="${color}"><title>${esc(row.label)}: 10Y ${row.t10.toFixed(2)}% / FF ${row.ff.toFixed(2)}% / 利差 ${sp >= 0 ? '+' : ''}${Math.round(sp * 100)}bp</title></rect>`;
      if (n <= 12 || i % 2 === 0 || i === n - 1) {
        html += `<text x="${cx.toFixed(1)}" y="262" text-anchor="middle" fill="#8a9bb5" font-size="9.5">${esc(row.label)}</text>`;
      }
    });

    const p10 = rows.map((r, i) => `${toX(i).toFixed(1)},${toRateY(r.t10).toFixed(1)}`).join(' ');
    const pff = rows.map((r, i) => `${toX(i).toFixed(1)},${toRateY(r.ff).toFixed(1)}`).join(' ');
    html += `<polyline points="${p10}" fill="none" stroke="#5b9bff" stroke-width="2.2"/>`;
    html += `<polyline points="${pff}" fill="none" stroke="#c084fc" stroke-width="2.2"/>`;
    svg.innerHTML = html;
  }

  function render(data, { view }) {
    if (!data || !Array.isArray(data.indicators)) {
      view.innerHTML = '<p class="panel empty">领先指标数据暂不可用，请稍后刷新重试。</p>';
      return () => {};
    }

    const { regimeSummary: r, dotPlot, spreadSeries, indicators } = data;
    const spreadPillClass = r.latestSpreadBp >= 25 ? 'pos' : r.latestSpreadBp >= 0 ? 'warn' : 'neg';
    const spreadPillText = r.latestSpreadBp >= 0 ? '已解除倒挂' : '收益率倒挂';
    const spreadSignedBp = `${r.latestSpreadBp >= 0 ? '+' : ''}${r.latestSpreadBp} bp`;

    const root = document.createElement('div');
    root.className = 'lei-root';

    // 1. Regime Summary Bar
    root.innerHTML = `
      <section class="lei-regime-bar" aria-label="宏观周期综合状态">
        <div class="lei-kpi highlight">
          <div class="lei-kpi-label"><span>美国领先经济综合状态（LEI）</span><span class="lei-pill ${esc(r.status)}">${esc(r.label)}</span></div>
          <div class="lei-kpi-val">${esc(r.score)} / 100 <span style="font-size:12px;font-weight:500;color:#8a9bb5;">综合扩散指数</span></div>
          <div class="lei-kpi-sub">${esc(r.summaryText)}</div>
        </div>
        <div class="lei-kpi">
          <div class="lei-kpi-label"><span>10Y 美债 - 联邦基金利差</span><span class="lei-pill ${spreadPillClass}">${spreadPillText}</span></div>
          <div class="lei-kpi-val">${esc(spreadSignedBp)}</div>
          <div class="lei-kpi-sub">10Y ${r.latest10Y.toFixed(2)}% vs 联邦基金 ${r.latestFedFunds.toFixed(2)}%</div>
        </div>
        <div class="lei-kpi">
          <div class="lei-kpi-label"><span>最新非农就业（NFP）</span><span class="lei-pill pos">月度</span></div>
          <div class="lei-kpi-val">${esc(r.latestNfp)}</div>
          <div class="lei-kpi-sub">失业率 ${esc(r.latestUnrate)}</div>
        </div>
        <div class="lei-kpi">
          <div class="lei-kpi-label"><span>初请失业金（周度）</span><span class="lei-pill pos">高频</span></div>
          <div class="lei-kpi-val">${esc(r.latestClaims)}</div>
          <div class="lei-kpi-sub">衰退警戒线 30 万</div>
        </div>
        <div class="lei-kpi">
          <div class="lei-kpi-label"><span>点阵图 2027 中位数</span><span class="lei-pill warn">FOMC SEP</span></div>
          <div class="lei-kpi-val">${r.dot2027Median.toFixed(3)}%</div>
          <div class="lei-kpi-sub">当前联邦基金 ${dotPlot.currentFedFunds.toFixed(2)}%</div>
        </div>
      </section>

      <section class="lei-hero-grid" aria-label="点阵图与利差图表">
        <div class="lei-panel">
          <div class="lei-panel-head">
            <h2>🎯 美联储点阵图（FOMC Dot Plot）</h2>
            <div class="lei-seg-tabs" id="lei-dot-meeting-tabs">
              <button class="active" data-meeting="latest" type="button">${esc(dotPlot.latest.label)}</button>
              <button data-meeting="prev" type="button">${esc(dotPlot.prev.label)}</button>
            </div>
          </div>
          <div class="lei-chart-box">
            <div class="lei-dot-tooltip" id="lei-dot-tooltip">悬停圆点查看各年份委员利率预期分布</div>
            <svg id="lei-dot-plot-svg" viewBox="0 0 640 270"></svg>
          </div>
          <div class="lei-panel-foot">
            <span>● 蓝点 = FOMC 委员预期 · 黄色折线 = 中位数 · 虚线 = 当前联邦基金利率 (${dotPlot.currentFedFunds.toFixed(2)}%)</span>
            <span>数据来源：Federal Reserve SEP</span>
          </div>
        </div>

        <div class="lei-panel">
          <div class="lei-panel-head">
            <h2>📉 利率差：10年期美债收益率 - 联邦基金利率</h2>
            <div class="lei-seg-tabs" id="lei-spread-range-tabs">
              <button type="button" data-range="1y">1Y</button>
              <button class="active" type="button" data-range="3y">3Y</button>
              <button type="button" data-range="5y">5Y</button>
            </div>
          </div>
          <div class="lei-chart-box">
            <svg id="lei-spread-svg" viewBox="0 0 560 270"></svg>
          </div>
          <div class="lei-panel-foot">
            <span>— 蓝色: 10Y 美债 (${r.latest10Y.toFixed(2)}%) · — 紫色: 联邦基金 (${r.latestFedFunds.toFixed(2)}%) · 柱状: 利差（红色为倒挂）</span>
            <span>
              <a href="https://tradingeconomics.com/united-states/government-bond-yield" target="_blank" rel="noopener">10Y ↗</a> ·
              <a href="https://tradingeconomics.com/united-states/interest-rate" target="_blank" rel="noopener">联邦基金 ↗</a>
            </span>
          </div>
        </div>
      </section>

      <section class="lei-filter-bar" aria-label="指标分类筛选">
        <div class="lei-cat-tabs" id="lei-cat-tabs">
          <button class="lei-cat-tab active" data-cat="all" type="button">全部指标 (${indicators.length})</button>
          ${CATEGORIES.map(c => {
            const count = indicators.filter(i => i.cat === c.id).length;
            return `<button class="lei-cat-tab" data-cat="${c.id}" type="button">${c.icon} ${esc(c.label)} (${count})</button>`;
          }).join('')}
        </div>
        <span style="font-size:12px;color:#8a9bb5;">💡 点击任意卡片可展开 12 期历史趋势与交易信号解读</span>
      </section>

      <div class="lei-sections" id="lei-sections-root"></div>
    `;

    // Modal element
    const backdrop = document.createElement('div');
    backdrop.className = 'lei-modal-backdrop';
    backdrop.id = 'lei-detail-backdrop';
    backdrop.innerHTML = `
      <div class="lei-modal" role="dialog" aria-modal="true" aria-labelledby="lei-modal-title">
        <div class="lei-modal-head">
          <h3 id="lei-modal-title">指标详情</h3>
          <button class="lei-btn-close" id="lei-modal-close" type="button">✕ 关闭</button>
        </div>
        <div id="lei-modal-body"></div>
      </div>
    `;

    view.replaceChildren(root, backdrop);

    const dotSvg = root.querySelector('#lei-dot-plot-svg');
    const dotTooltip = root.querySelector('#lei-dot-tooltip');
    const spreadSvg = root.querySelector('#lei-spread-svg');
    const sectionsRoot = root.querySelector('#lei-sections-root');
    const modalTitle = backdrop.querySelector('#lei-modal-title');
    const modalBody = backdrop.querySelector('#lei-modal-body');

    function openModal(ind) {
      modalTitle.textContent = `${ind.name}（${ind.en}）`;
      const ptsArr = Array.isArray(ind.series) && ind.series.length ? ind.series : [0, 0];
      const min = Math.min(...ptsArr);
      const max = Math.max(...ptsArr);
      const span = max - min || 1;
      const denom = Math.max(1, ptsArr.length - 1);
      const pts = ptsArr
        .map((v, i) => `${(20 + (i / denom) * 580).toFixed(1)},${(130 - ((v - min) / span) * 105).toFixed(1)}`)
        .join(' ');
      const firstDate = ind.dates?.[0] || '';
      const lastDate = ind.latestDate || ind.dates?.[ind.dates.length - 1] || '';
      const secondaryLinkHtml = ind.secondaryUrl
        ? ` · <a href="${esc(ind.secondaryUrl)}" target="_blank" rel="noopener" style="font-weight:600;">联邦基金利率 ↗</a>`
        : '';

      modalBody.innerHTML = `
        <div style="display:flex;align-items:baseline;gap:12px;flex-wrap:wrap;margin-bottom:12px;">
          <strong style="font-size:26px;font-variant-numeric:tabular-nums;">${esc(ind.value)}</strong>
          <span style="color:#8a9bb5;">${esc(ind.prev)}</span>
          <span class="lei-pill ${esc(ind.status)}">${esc(ind.badge)}</span>
          <span style="margin-left:auto;font-size:11px;color:#8a9bb5;">${esc(ind.source === 'FRED' ? 'FRED 实测' : '基准参考')} · ${esc(lastDate)}</span>
        </div>
        <div class="lei-chart-box lei-modal-chart" style="margin-bottom:12px;">
          <svg viewBox="0 0 620 150" aria-label="12期历史走势">
            <polyline points="${pts}" fill="none" stroke="${statusColor(ind.status)}" stroke-width="2.5"/>
            <text x="20" y="146" fill="#8a9bb5" font-size="10">${esc(firstDate)}</text>
            <text x="600" y="146" text-anchor="end" fill="#8a9bb5" font-size="10">${esc(lastDate)}</text>
            <text x="20" y="16" fill="#8a9bb5" font-size="10">区间 ${min.toFixed(2)} ~ ${max.toFixed(2)}</text>
          </svg>
        </div>
        <p style="margin:0 0 8px;color:#e6edf7;"><strong>核心逻辑：</strong>${esc(ind.note)}</p>
        <p style="margin:0 0 14px;color:#b8cbe6;"><strong>交易与资产配置启示：</strong>${esc(ind.implication)}</p>
        <div>
          <a href="${esc(ind.url)}" target="_blank" rel="noopener" style="font-weight:600;">在 TradingEconomics 查看官方历史发布日历 ↗</a>${secondaryLinkHtml}
        </div>
      `;
      backdrop.classList.add('open');
    }

    function closeModal() {
      backdrop.classList.remove('open');
    }

    function renderSections(filterCat) {
      sectionsRoot.innerHTML = '';
      CATEGORIES.filter(c => filterCat === 'all' || c.id === filterCat).forEach(cat => {
        const items = indicators.filter(i => i.cat === cat.id);
        if (!items.length) return;
        const sec = document.createElement('section');
        sec.className = 'lei-section-block';
        sec.innerHTML = `
          <div class="lei-section-title">
            <h3><span>${cat.icon}</span> ${esc(cat.title)}</h3>
            <span style="font-size:12px;color:#8a9bb5;">${esc(cat.desc)}</span>
          </div>
          <div class="lei-cards-grid">
            ${items.map(ind => `
              <article class="lei-ind-card" data-id="${esc(ind.id)}" tabindex="0" role="button">
                <div class="lei-ind-top">
                  <div>
                    <div class="lei-ind-name">${esc(ind.name)}</div>
                    <div class="lei-ind-en">${esc(ind.en)}</div>
                  </div>
                  <span class="lei-pill ${esc(ind.status)}">${esc(ind.badge)}</span>
                </div>
                <div class="lei-ind-mid">
                  <div>
                    <div class="lei-ind-value">${esc(ind.value)}</div>
                    <div class="lei-ind-prev">${esc(ind.prev)}</div>
                  </div>
                  ${sparkSvg(ind.series, ind.status)}
                </div>
                <div class="lei-ind-note">${esc(ind.note)}</div>
                <div class="lei-ind-foot">
                  <span>${esc(ind.latestDate)} · ${ind.source === 'FRED' ? 'FRED' : '参考基线'}</span>
                  <span class="lei-ind-links">
                    <a href="${esc(ind.url)}" target="_blank" rel="noopener">TradingEconomics ↗</a>
                    ${ind.secondaryUrl ? `<a href="${esc(ind.secondaryUrl)}" target="_blank" rel="noopener">利率 ↗</a>` : ''}
                  </span>
                </div>
              </article>
            `).join('')}
          </div>
        `;
        sectionsRoot.appendChild(sec);
      });

      sectionsRoot.querySelectorAll('.lei-ind-card a').forEach(link => {
        link.addEventListener('click', e => e.stopPropagation());
      });

      sectionsRoot.querySelectorAll('.lei-ind-card').forEach(card => {
        const trigger = () => {
          const ind = indicators.find(i => i.id === card.dataset.id);
          if (ind) openModal(ind);
        };
        card.addEventListener('click', trigger);
        card.addEventListener('keydown', e => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            trigger();
          }
        });
      });
    }

    root.querySelectorAll('#lei-dot-meeting-tabs button').forEach(btn => {
      btn.addEventListener('click', () => {
        root.querySelectorAll('#lei-dot-meeting-tabs button').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        renderDotPlotSvg(dotSvg, dotTooltip, dotPlot, btn.dataset.meeting);
      });
    });

    root.querySelectorAll('#lei-spread-range-tabs button').forEach(btn => {
      btn.addEventListener('click', () => {
        root.querySelectorAll('#lei-spread-range-tabs button').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        renderSpreadSvg(spreadSvg, spreadSeries, btn.dataset.range);
      });
    });

    root.querySelectorAll('#lei-cat-tabs button').forEach(btn => {
      btn.addEventListener('click', () => {
        root.querySelectorAll('#lei-cat-tabs button').forEach(b => b.classList.remove('active'));
        btn.classList.add('active');
        renderSections(btn.dataset.cat);
      });
    });

    backdrop.querySelector('#lei-modal-close').addEventListener('click', closeModal);
    backdrop.addEventListener('click', e => {
      if (e.target === backdrop) closeModal();
    });

    const onKeyDown = e => {
      if (e.key === 'Escape' && backdrop.classList.contains('open')) closeModal();
    };
    window.addEventListener('keydown', onKeyDown);

    renderDotPlotSvg(dotSvg, dotTooltip, dotPlot, 'latest');
    renderSpreadSvg(spreadSvg, spreadSeries, '3y');
    renderSections('all');

    return () => {
      window.removeEventListener('keydown', onKeyDown);
      backdrop.remove();
    };
  }

  window.MacroLei = { render };
})();
