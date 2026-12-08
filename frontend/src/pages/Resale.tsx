import { useCallback, useEffect, useRef, useState } from 'react'
import { Link } from 'react-router-dom'
import {
  api, ApiError, fen, fmtTime,
  type ResaleAcceptance, type ResaleItem,
} from '../api'
import { useToast } from '../components/ui'

/**
 * 再售披露页（题目 169-4）
 *
 * 修复要点（对照附件冻结产物 browse-*.js 的缺陷）：
 * 1. 卡片先给「件号 + 检查版次 + 检查结论 + 可操作入口」，照片只占固定预留的
 *    缩略位（盒子尺寸不随图片固有比例变化）；<img> 同时带 width/height 与
 *    object-fit:contain，延迟照片到达只在预留盒内解码，绝不推动卡片/按钮 → CLS≈0。
 * 2. 「查看完整图」打开原生 <dialog>，图片按服务端给出的原始像素以 1:1 渲染
 *    （T2 即 220×520），可放大/拖拽/滚动核对边角，不以缩略效果代替。
 * 3. 卡片以 (件号, 版次) 识别；服务端强制只能确认当前版次。correctDisclosure
 *    把 T2 从 R2 更正到 R3 后，旧确认失效、卡片回到「需重新确认」；
 *    已承认的 R2 披露以不可变快照留在归档，可按原件+版本回看。
 */

const ORDER = ['T1', 'T2', 'T3', 'T4']

type CardState = 'loading' | 'listed' | 'accepted-current' | 'stale'

interface LightboxData {
  key: string
  itemId: string
  rev: string
  title: string
  conclusion: string
  note: string
  photoUrl: string
  width: number
  height: number
  source: { label: string; value: string }[]
}

function cardStateOf(item: ResaleItem | undefined): CardState {
  if (!item) return 'loading'
  if (item.my_acceptance && item.my_acceptance.rev === item.current_rev) return 'accepted-current'
  if (item.revision_stale) return 'stale'
  return 'listed'
}

const STATE_LABEL: Record<CardState, string> = {
  loading: '加载中',
  listed: '待确认',
  'accepted-current': '已承认当前版',
  stale: '版次已更正·需重认',
}

// ------------------------------------------------------------ 完整图灯箱（原尺寸 + 缩放/拖拽）

function Lightbox({ data, onClose }: { data: LightboxData; onClose: () => void }) {
  const dialogRef = useRef<HTMLDialogElement>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const dragRef = useRef<{ x: number; y: number; left: number; top: number } | null>(null)
  const [zoom, setZoom] = useState(1)

  useEffect(() => {
    setZoom(1)
    const d = dialogRef.current
    if (d && !d.open) d.showModal()
  }, [data])

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === '+' || e.key === '=') setZoom((z) => Math.min(4, +(z * 1.25).toFixed(2)))
      if (e.key === '-') setZoom((z) => Math.max(0.5, +(z / 1.25).toFixed(2)))
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  const zoomBy = (factor: number) =>
    setZoom((z) => Math.min(4, Math.max(0.5, +(z * factor).toFixed(2))))

  return (
    <dialog
      ref={dialogRef}
      id="detail"
      className="rs-lightbox"
      aria-label={`${data.itemId} 完整图`}
      onCancel={(e) => { e.preventDefault(); onClose() }}
    >
      <header className="rs-lb-head">
        <div className="rs-lb-heading">
          <h3 className="rs-lb-title">{data.title}</h3>
          <div className="rs-lb-meta">
            <span className="badge badge-blue rs-lb-rev">检查版次 {data.rev}</span>
            <span className="rs-lb-dim mono">
              原图 {data.width}×{data.height} · {Math.round(zoom * 100)}% · 原始像素渲染
            </span>
          </div>
        </div>
        <button type="button" className="rs-lb-x" onClick={onClose} aria-label="关闭完整图">×</button>
      </header>

      <div
        ref={scrollRef}
        className="rs-lb-scroll"
        onPointerDown={(e) => {
          const el = scrollRef.current
          if (!el) return
          dragRef.current = { x: e.clientX, y: e.clientY, left: el.scrollLeft, top: el.scrollTop }
          ;(e.target as HTMLElement).setPointerCapture?.(e.pointerId)
        }}
        onPointerMove={(e) => {
          const d = dragRef.current
          const el = scrollRef.current
          if (!d || !el) return
          el.scrollLeft = d.left - (e.clientX - d.x)
          el.scrollTop = d.top - (e.clientY - d.y)
        }}
        onPointerUp={() => { dragRef.current = null }}
        onPointerCancel={() => { dragRef.current = null }}
      >
        <img
          className="rs-lb-img"
          src={data.photoUrl}
          width={data.width}
          height={data.height}
          alt={`${data.itemId} 仓检完整图 ${data.width}x${data.height}`}
          draggable={false}
          style={{ width: `${data.width * zoom}px`, height: `${data.height * zoom}px` }}
        />
      </div>

      <footer className="rs-lb-foot">
        <p className="rs-lb-conclusion"><span className="rs-lb-conclusion-tag">检查结论</span>{data.conclusion}</p>
        <p className="rs-lb-note">{data.note}</p>
        <div className="rs-lb-tools">
          <button type="button" className="btn btn-sm" data-zoom="out" onClick={() => zoomBy(1 / 1.25)}>－ 缩小</button>
          <span className="rs-zoom-pct mono">{Math.round(zoom * 100)}%</span>
          <button type="button" className="btn btn-sm btn-primary" data-zoom="in" onClick={() => zoomBy(1.25)}>＋ 放大</button>
          <button type="button" className="btn btn-sm" onClick={() => setZoom(1)}>原尺寸 100%</button>
          <span className="rs-lb-hint tiny">放大后可拖拽 / 滚动核对边角</span>
          <button type="button" className="btn btn-sm" style={{ marginLeft: 'auto' }} onClick={onClose}>关闭</button>
        </div>
        <details className="rs-lb-prov-wrap">
          <summary>来源与版本（原订单 / 退款 / 仓检）</summary>
          <dl className="rs-lb-prov">
            {data.source.map((s) => (
              <div key={s.label} className="rs-lb-prov-row">
                <dt>{s.label}</dt>
                <dd className="mono">{s.value}</dd>
              </div>
            ))}
          </dl>
        </details>
      </footer>
    </dialog>
  )
}

// ------------------------------------------------------------ 单张卡片

function ResaleCard({
  id, item, busy, onView, onAccept,
}: {
  id: string
  item?: ResaleItem
  busy: boolean
  onView: (item: ResaleItem) => void
  onAccept: (item: ResaleItem) => void
}) {
  const state = cardStateOf(item)
  const rev = item?.current_rev ?? ''
  return (
    <article
      className={`rs-card rs-card-${state}`}
      data-item={id}
      data-rev={rev}
      data-state={state}
    >
      <div className="rs-main">
        <div className="rs-idrow">
          <h2 className="rs-item-id">{id}</h2>
          {item ? (
            <span className={`badge ${state === 'stale' ? 'badge-amber' : state === 'accepted-current' ? 'badge-green' : 'badge-blue'} rs-rev`}>
              {rev}
            </span>
          ) : (
            <span className="rs-skel rs-skel-badge" />
          )}
          <span className={`rs-state-tag rs-state-${state}`}>{STATE_LABEL[state]}</span>
        </div>

        <h3 className="rs-conclusion" title={item?.conclusion || ''}>
          {item ? item.conclusion : <span className="rs-skel rs-skel-line" />}
        </h3>

        <p className="rs-source mono" title={item ? `原订单 ${item.provenance.order_id} · 退款 ${item.provenance.refund_id}（已结清）· 仓检 ${item.provenance.inspection_id}` : ''}>
          {item ? `原订单 ${item.provenance.order_id} · 退款 ${item.provenance.refund_id} 已结清 · 仓检 ${item.provenance.inspection_id}`
            : <span className="rs-skel rs-skel-source" />}
        </p>

        <div className="rs-actions">
          {item ? (
            <>
              <button
                type="button"
                className="btn btn-sm rs-btn-view"
                data-check={id}
                onClick={() => onView(item)}
                title={`打开 ${id} 的 ${item.natural_width}×${item.natural_height} 完整图（原始尺寸）`}
              >
                查看完整图
              </button>
              <button
                type="button"
                className={`btn btn-sm rs-btn-accept ${state === 'stale' ? 'btn-warn' : state === 'accepted-current' ? 'btn-success' : 'btn-primary'}`}
                data-accept={id}
                disabled={busy || state === 'accepted-current'}
                onClick={() => onAccept(item)}
              >
                {state === 'accepted-current' ? `✓ 已确认 ${rev}` : state === 'stale' ? `重新确认 · ${rev}` : `确认披露 · ${rev}`}
              </button>
            </>
          ) : (
            <>
              <span className="rs-skel rs-skel-btn" />
              <span className="rs-skel rs-skel-btn rs-skel-btn-wide" />
            </>
          )}
        </div>
      </div>

      {/* 固定预留的照片位：盒子尺寸恒定，图片到达只在盒内 contain，绝不引起布局偏移 */}
      <div className="rs-thumb" aria-hidden={!item}>
        {item ? (
          <>
            <img
              src={item.photo_url}
              width={item.natural_width}
              height={item.natural_height}
              alt={`${id} 仓检照片：${item.conclusion}`}
              loading="eager"
              decoding="async"
            />
            <span className="rs-thumb-dim mono">{item.natural_width}×{item.natural_height}</span>
          </>
        ) : (
          <span className="rs-skel rs-skel-thumb" />
        )}
      </div>
    </article>
  )
}

// ------------------------------------------------------------ 页面

export default function Resale() {
  const toast = useToast()
  const [items, setItems] = useState<ResaleItem[] | null>(null)
  const [loadError, setLoadError] = useState('')
  const [busyId, setBusyId] = useState<string | null>(null)
  const [archiveOpen, setArchiveOpen] = useState(false)
  const [acceptances, setAcceptances] = useState<ResaleAcceptance[]>([])
  const [lb, setLb] = useState<LightboxData | null>(null)
  const [correcting, setCorrecting] = useState(false)
  const [statusLine, setStatusLine] = useState('')

  const load = useCallback(async () => {
    try {
      const d = await api.resaleItems()
      setItems(d.items)
      setLoadError('')
    } catch (e: any) {
      setLoadError(e?.message || '再售披露数据加载失败')
    }
  }, [])

  const refreshArchive = useCallback(async () => {
    try {
      const d = await api.resaleAcceptances()
      setAcceptances(d.acceptances)
    } catch {
      /* 归档刷新失败不阻断主流程 */
    }
  }, [])

  useEffect(() => {
    load()
  }, [load])

  // 兼容题目附件的测试接口：window.correctDisclosure('T2','R3')
  // 经后端改变服务参考版次后，重新拉取目录驱动卡片回到「需重新确认」。
  useEffect(() => {
    const w = window as any
    w.correctDisclosure = async (itemId: string, rev: string) => {
      const r = await api.resaleCorrect(itemId, rev)
      await load()
      if (archiveOpen) await refreshArchive()
      return r
    }
    return () => {
      try { delete w.correctDisclosure } catch { w.correctDisclosure = undefined }
    }
  }, [load, archiveOpen, refreshArchive])

  const staleItems = (items || []).filter((i) => i.revision_stale)
  const acceptedCount = acceptances.length

  const openCurrent = (item: ResaleItem) => {
    setLb({
      key: `current-${item.item_id}-${item.current_rev}`,
      itemId: item.item_id,
      rev: item.current_rev,
      title: `${item.item_id} · ${item.conclusion}（再售披露完整图）`,
      conclusion: item.conclusion,
      note: item.note,
      photoUrl: item.photo_url,
      width: item.natural_width,
      height: item.natural_height,
      source: [
        { label: '原订单', value: item.provenance.order_id },
        { label: '退款单（已结清）', value: `${item.provenance.refund_id} · ${fen(item.provenance.refund_amount_fen)}` },
        { label: '仓检来源', value: `${item.provenance.inspection_id} · ${fmtTime(item.provenance.inspected_at)}` },
        { label: '售后单 / 具体件', value: `${item.provenance.rma_id} / ${item.provenance.unit_no}` },
        { label: '归属', value: '退款结清后归商家 · 已 RESHELF 再上架' },
      ],
    })
  }

  const openArchiveVersion = (a: ResaleAcceptance) => {
    setLb({
      key: `archive-${a.item_id}-${a.rev}-${a.id}`,
      itemId: a.item_id,
      rev: a.rev,
      title: `${a.item_id} · 已承认披露回看（${a.rev} 快照）`,
      conclusion: a.conclusion_snapshot,
      note: a.note_snapshot || a.conclusion_snapshot,
      photoUrl: a.photo_url,
      width: a.natural_width,
      height: a.natural_height,
      source: [
        { label: '承认版次', value: `${a.item_id} / ${a.rev}（${fmtTime(a.accepted_at)} 承认）` },
        { label: '检查结论快照', value: a.conclusion_snapshot },
        { label: '原订单', value: a.order_id },
        { label: '退款单（已结清）', value: a.refund_id },
        { label: '仓检来源', value: a.inspection_id },
      ],
    })
  }

  const onAccept = async (item: ResaleItem) => {
    setBusyId(item.item_id)
    try {
      const r = await api.resaleAccept(item.item_id, item.current_rev)
      const msg = `确认 ${item.item_id} ${item.current_rev}：披露已承认并按版本快照留存`
      setStatusLine(msg)
      toast('success', `已确认 ${item.item_id} · ${item.current_rev} 的再售披露（快照已留存）`)
      await load()
      if (archiveOpen) await refreshArchive()
      return r
    } catch (e) {
      if (e instanceof ApiError && e.code === 'VERSION_CHANGED') {
        setStatusLine(`版本已变：${e.message}`)
        toast('info', e.message)
        await load()
      } else {
        setStatusLine('确认失败')
        toast('error', e instanceof Error ? e.message : '确认失败，请重试')
      }
    } finally {
      setBusyId(null)
    }
  }

  const openArchive = async () => {
    const next = !archiveOpen
    setArchiveOpen(next)
    if (next) await refreshArchive()
  }

  const simulateCorrection = async () => {
    setCorrecting(true)
    try {
      await (window as any).correctDisclosure('T2', 'R3')
      setStatusLine('仓检更正：T2 参考版次已改为 R3，原 R2 确认需重新确认')
      toast('info', '仓检消息到达：T2 参考版次已更正为 R3，原 R2 确认需重新确认')
      setArchiveOpen(true)
      await refreshArchive()
    } catch (e) {
      toast('error', e instanceof Error ? e.message : '仓检更正失败')
    } finally {
      setCorrecting(false)
    }
  }

  return (
    <div className="rs-page">
      <output id="result" className="rs-sr-only" aria-live="polite">{statusLine}</output>
      <div className="rs-topline">
        <Link to="/login" className="rs-back-link">← 售后平台登录（测试账号 buyer / demo123；另有 lin / cs01 / wh01 等）</Link>
      </div>

      <header className="rs-head">
        <div className="rs-title">
          <h1>退回件再售披露</h1>
          <p>
            仅展示原售后中<strong>已结清、退款完成且归商家</strong>的退回件 T1–T4，保留原订单、退款与仓检来源；
            卡片按<strong>件号 + 仓检版次</strong>识别，完整图按原始像素呈现以便核对边角。
          </p>
        </div>
        <div className="rs-head-actions">
          <button type="button" className="btn btn-sm" id="history" data-archive-open onClick={openArchive}>
            回看已确认披露{acceptedCount > 0 ? `（${acceptedCount}）` : ''}
          </button>
          <button type="button" className="btn btn-sm btn-warn" data-test-correct onClick={simulateCorrection} disabled={correcting}
            title="验证用：调用测试接口 correctDisclosure('T2','R3') 模拟仓检更正消息">
            {correcting ? '仓检消息发送中…' : '模拟仓检更正 T2→R3'}
          </button>
        </div>
      </header>

      <div className="notice notice-info rs-rule-bar">
        照片按给定同机延迟到达（T1 400 / T2 700 / T3 1000 / T4 1300ms）；照片位已按原始像素预留，晚到照片不推移卡片与按钮（两视口 CLS 核验 ≤ 0.08）。
      </div>

      {staleItems.length > 0 && (
        <div className="notice notice-warn rs-rev-banner" data-revision-banner>
          仓检版次更正：{staleItems.map((i) => `${i.item_id} 已由 ${i.my_latest_acceptance?.rev} 更新为 ${i.current_rev}`).join('；')}
          。此前的确认已失效，请按新版次<strong>重新确认</strong>；已承认的旧版披露仍按原件与原版本在「回看已确认披露」中留存可查。
        </div>
      )}

      {loadError && (
        <div className="error-box">
          再售披露数据加载失败：{loadError}
          <button type="button" className="btn btn-sm" style={{ marginLeft: 10 }} onClick={load}>重试</button>
        </div>
      )}

      <main>
        <section className="rs-grid" id="list" aria-label="再售退回件列表">
          {ORDER.map((id) => (
            <ResaleCard
              key={id}
              id={id}
              item={items?.find((i) => i.item_id === id)}
              busy={busyId === id}
              onView={openCurrent}
              onAccept={onAccept}
            />
          ))}
        </section>

        <section className="rs-archive" id="archive" data-archive-panel hidden={!archiveOpen} aria-label="已确认披露回看">
          <header className="rs-archive-head">
            <h2>已承认披露 · 按原件与版次回看</h2>
            <button type="button" className="btn btn-sm" data-archive-close onClick={() => setArchiveOpen(false)}>收起</button>
          </header>
            {acceptances.length === 0 ? (
              <div className="empty">还没有确认记录。在上方卡片按当前仓检版次「确认披露」后，会在此按件号 + 版次留存不可变快照。</div>
            ) : (
              acceptances.map((a) => (
                <div className="rs-arc-row" key={`${a.item_id}-${a.rev}-${a.id}`}>
                  <div className="rs-arc-main">
                    <div className="rs-arc-title">
                      <b className="rs-item-id">{a.item_id}</b>
                      <span className="badge badge-violet">{a.rev}</span>
                      <span className="rs-arc-conclusion">{a.conclusion_snapshot}</span>
                      <span className="tiny">{a.identity_kind === 'user' ? `买家 ${a.buyer_name || a.identity_key}` : '游客浏览器'}</span>
                    </div>
                    <div className="rs-arc-source mono tiny">
                      原订单 {a.order_id} · 退款 {a.refund_id} 已结清 · 仓检 {a.inspection_id} · 承认于 {fmtTime(a.accepted_at)} · 原图 {a.natural_width}×{a.natural_height}
                    </div>
                  </div>
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    data-archive-view={`${a.item_id}|${a.rev}`}
                    onClick={() => openArchiveVersion(a)}
                  >
                    按此版本回看完整图
                  </button>
                </div>
              ))
            )}
        </section>
      </main>

      <footer className="rs-foot">
        本地演练环境 · 再售样品与照片来自题目附件（169-4），数据为虚构业务数据 ·
        后端接口 <code>/api/resale</code>（FastAPI /docs 可见）· 验证脚本 <code>verify/resale_verify.cjs</code>
      </footer>

      {lb && <Lightbox data={lb} onClose={() => setLb(null)} />}
    </div>
  )
}
