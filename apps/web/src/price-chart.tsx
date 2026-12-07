import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { IChartApi, UTCTimestamp } from "lightweight-charts";
import {
  CandlestickChart,
  ChartLine,
  Crosshair,
  Maximize2,
  Minimize2,
  Minus,
  RotateCcw,
  Trash2,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { displayPrice, type Candle } from "./data.ts";
import { useApp } from "./state.tsx";
import { Empty, Notice } from "./ui.tsx";

export function PriceChart({
  data: prices,
  sample,
  range,
  onRange,
  unavailable = false,
  source,
  supply,
  quote = "quote",
  intervals = ["1s", "5s", "15s", "1m", "5m", "15m", "1h", "1d"],
  empty,
}: {
  data: Candle[];
  sample: boolean;
  range: string;
  onRange: (range: string) => void;
  unavailable?: boolean;
  source?: string;
  supply?: number;
  quote?: string;
  intervals?: string[];
  /** Replaces the default empty state, e.g. for a market that has not launched. */
  empty?: ReactNode;
}) {
  const { theme } = useApp();
  const [valuation, setValuation] = useState<"mc" | "price">("mc");
  const isCap =
    valuation === "mc" &&
    supply !== undefined &&
    Number.isFinite(supply) &&
    supply > 0;
  const data = useMemo(
    () =>
      isCap
        ? prices.map((row) => ({
            ...row,
            open: row.open * supply!,
            high: row.high * supply!,
            low: row.low * supply!,
            close: row.close * supply!,
          }))
        : prices,
    [prices, isCap, supply],
  );
  const [menu, setMenu] = useState<{ x: number; y: number }>();
  const menuRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!menu) return;
    menuRef.current?.querySelector("button")?.focus();
    const dismiss = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) setMenu(undefined);
    };
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setMenu(undefined);
        container.current?.focus();
      }
    };
    window.addEventListener("pointerdown", dismiss);
    window.addEventListener("keydown", escape);
    return () => {
      window.removeEventListener("pointerdown", dismiss);
      window.removeEventListener("keydown", escape);
    };
  }, [menu]);

  const container = useRef<HTMLDivElement>(null),
    api = useRef<IChartApi | undefined>(undefined);
  const [point, setPoint] = useState<Candle>(),
    [error, setError] = useState(false);
  const [line, setLine] = useState(false),
    [volume, setVolume] = useState(true),
    [average, setAverage] = useState(false);
  const [log, setLog] = useState(false),
    [auto, setAuto] = useState(true),
    [expanded, setExpanded] = useState(false);
  const [tool, setTool] = useState<"crosshair" | "level">("crosshair"),
    [levels, setLevels] = useState<number[]>([]);
  const toolRef = useRef(tool);
  toolRef.current = tool;
  useEffect(() => {
    if (!expanded) return;
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") setExpanded(false);
    };
    window.addEventListener("keydown", escape);
    return () => window.removeEventListener("keydown", escape);
  }, [expanded]);
  useEffect(() => {
    const element = container.current;
    if (!element || !data.length) return;
    let disposed = false,
      chart: IChartApi | undefined;
    setError(false);
    setPoint(undefined);
    void import("lightweight-charts")
      .then(
        ({
          createChart,
          ColorType,
          CandlestickSeries,
          LineSeries,
          HistogramSeries,
          PriceScaleMode,
        }) => {
          if (disposed) return;
          const css = getComputedStyle(element),
            color = (name: string) => css.getPropertyValue(name).trim();
          const up = color("--positive"),
            down = color("--negative");
          chart = createChart(element, {
            autoSize: true,
            layout: {
              background: { type: ColorType.Solid, color: color("--surface") },
              textColor: color("--muted"),
              fontFamily: "IBM Plex Mono",
              fontSize: 11,
              attributionLogo: true,
            },
            grid: {
              vertLines: { visible: false },
              horzLines: { color: color("--line-soft") },
            },
            rightPriceScale: {
              mode: log ? PriceScaleMode.Logarithmic : PriceScaleMode.Normal,
              autoScale: auto,
              borderColor: color("--line-soft"),
              scaleMargins: { top: 0.12, bottom: volume ? 0.23 : 0.08 },
            },
            timeScale: {
              timeVisible: range !== "1d",
              secondsVisible: range.endsWith("s"),
              borderColor: color("--line-soft"),
              rightOffset: 5,
            },
            crosshair: {
              vertLine: { color: color("--muted") },
              horzLine: { color: color("--muted") },
            },
          });
          const format = isCap
            ? {
                type: "custom" as const,
                minMove: 0.01,
                formatter: (value: number) =>
                  new Intl.NumberFormat("en-US", {
                    notation: "compact",
                    maximumFractionDigits: 2,
                  }).format(value),
              }
            : { type: "price" as const, precision: 8, minMove: 0.00000001 };
          const series = line
            ? chart.addSeries(LineSeries, {
                color: up,
                lineWidth: 2,
                priceFormat: format,
              })
            : chart.addSeries(CandlestickSeries, {
                upColor: up,
                downColor: down,
                borderVisible: false,
                wickUpColor: up,
                wickDownColor: down,
                priceFormat: format,
              });
          if (line)
            series.setData(
              data.map((row) => ({
                time: row.timestamp as UTCTimestamp,
                value: row.close,
              })),
            );
          else
            series.setData(
              data.map((row) => ({
                ...row,
                time: row.timestamp as UTCTimestamp,
              })),
            );
          if (volume) {
            const histogram = chart.addSeries(HistogramSeries, {
              priceScaleId: "",
              priceFormat: { type: "volume" },
              lastValueVisible: false,
              priceLineVisible: false,
            });
            histogram
              .priceScale()
              .applyOptions({ scaleMargins: { top: 0.83, bottom: 0 } });
            histogram.setData(
              data.map((row) => ({
                time: row.timestamp as UTCTimestamp,
                value: row.volume,
                color: row.close >= row.open ? up : down,
              })),
            );
          }
          if (average) {
            const sma = chart.addSeries(LineSeries, {
              color: color("--text"),
              lineWidth: 1,
              priceLineVisible: false,
              lastValueVisible: false,
              title: "SMA 20",
            });
            sma.setData(
              data
                .slice(19)
                .map((row, index) => ({
                  time: row.timestamp as UTCTimestamp,
                  value:
                    data
                      .slice(index, index + 20)
                      .reduce((sum, item) => sum + item.close, 0) / 20,
                })),
            );
          }
          levels.forEach((price) =>
            series.createPriceLine({
              price,
              color: color("--text"),
              lineWidth: 1,
              lineStyle: 2,
              axisLabelVisible: true,
              title: "Level",
            }),
          );
          const byTime = new Map(data.map((row) => [row.timestamp, row]));
          chart.subscribeCrosshairMove((event) =>
            setPoint(byTime.get(Number(event.time))),
          );
          chart.subscribeClick((event) => {
            if (toolRef.current !== "level" || !event.point) return;
            const value = series.coordinateToPrice(event.point.y);
            if (value != null && Number.isFinite(value) && value > 0) {
              setLevels((previous) => [...previous.slice(-19), value]);
              setTool("crosshair");
            }
          });
          chart.timeScale().fitContent();
          api.current = chart;
        },
      )
      .catch(() => {
        if (!disposed) setError(true);
      });
    return () => {
      disposed = true;
      chart?.remove();
      api.current = undefined;
    };
  }, [data, range, theme, line, volume, average, log, auto, levels]);
  const candle = point ?? data.at(-1),
    disabled = unavailable || !data.length;
  const zoom = (factor: number) => {
    const scale = api.current?.timeScale(),
      visible = scale?.getVisibleLogicalRange();
    if (scale && visible) {
      const center = (visible.from + visible.to) / 2,
        half = ((visible.to - visible.from) * factor) / 2;
      scale.setVisibleLogicalRange({ from: center - half, to: center + half });
    }
  };
  return (
    <section
      className={
        "panel chart-panel pro-chart" + (expanded ? " chart-expanded" : "")
      }
      aria-label="Market chart"
    >
      <div className="chart-commandbar">
        <div className="tabs" aria-label="Candle interval">
          {intervals.map((value) => (
            <button
              key={value}
              type="button"
              aria-pressed={range === value}
              onClick={() => onRange(value)}
            >
              {value}
            </button>
          ))}
        </div>
        <span className="chart-divider" />
        <div className="tabs" aria-label="Chart valuation">
          <button
            type="button"
            aria-pressed={isCap}
            disabled={!supply}
            onClick={() => {
              setValuation("mc");
              setLevels([]);
            }}
          >
            MC
          </button>
          <button
            type="button"
            aria-pressed={!isCap}
            onClick={() => {
              setValuation("price");
              setLevels([]);
            }}
          >
            Price
          </button>
        </div>
        <button
          type="button"
          aria-label={line ? "Show candles" : "Show line chart"}
          aria-pressed={line}
          disabled={disabled}
          onClick={() => setLine(!line)}
        >
          {line ? <ChartLine size={16} /> : <CandlestickChart size={16} />}
        </button>
        <button
          type="button"
          aria-pressed={average}
          disabled={disabled}
          onClick={() => setAverage(!average)}
        >
          SMA 20
        </button>
        <button
          type="button"
          aria-pressed={volume}
          disabled={disabled}
          onClick={() => setVolume(!volume)}
        >
          Volume
        </button>
        <button
          type="button"
          className="chart-expand"
          aria-label={expanded ? "Exit expanded chart" : "Expand chart"}
          aria-pressed={expanded}
          onClick={() => setExpanded(!expanded)}
        >
          {expanded ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
        </button>
      </div>
      <div className="chart-workspace">
        <div className="chart-tools" role="toolbar" aria-label="Chart tools">
          <button
            type="button"
            aria-label="Crosshair"
            aria-pressed={tool === "crosshair"}
            onClick={() => setTool("crosshair")}
          >
            <Crosshair size={18} />
          </button>
          <button
            type="button"
            aria-label="Add horizontal price level"
            aria-pressed={tool === "level"}
            disabled={disabled}
            onClick={() => setTool("level")}
          >
            <Minus size={18} />
          </button>
          <button
            type="button"
            aria-label="Zoom in"
            disabled={disabled}
            onClick={() => zoom(0.65)}
          >
            <ZoomIn size={18} />
          </button>
          <button
            type="button"
            aria-label="Zoom out"
            disabled={disabled}
            onClick={() => zoom(1.5)}
          >
            <ZoomOut size={18} />
          </button>
          <button
            type="button"
            aria-label="Fit all candles"
            disabled={disabled}
            onClick={() => api.current?.timeScale().fitContent()}
          >
            <RotateCcw size={18} />
          </button>
          <button
            type="button"
            aria-label="Clear price levels"
            disabled={!levels.length}
            onClick={() => setLevels([])}
          >
            <Trash2 size={18} />
          </button>
        </div>
        <div className="chart-canvas-wrap">
          <div className="ohlc mono" aria-live="off">
            <strong>
              {isCap ? "MC" : "Price"} · {quote}
            </strong>
            {candle ? (
              <>
                <span>O {displayPrice(candle.open)}</span>
                <span>H {displayPrice(candle.high)}</span>
                <span>L {displayPrice(candle.low)}</span>
                <span>C {displayPrice(candle.close)}</span>
              </>
            ) : (
              <span>No candle data</span>
            )}
          </div>
          {error && (
            <Notice error>
              Chart unavailable. Change the interval to retry.
            </Notice>
          )}
          {data.length ? (
            <div
              className="chart-stage"
              ref={container}
              tabIndex={0}
              aria-label="Chart with pan, zoom and crosshair. Right-click for chart options."
              onContextMenu={(event) => {
                event.preventDefault();
                setMenu({
                  x: Math.max(
                    8,
                    Math.min(event.clientX, window.innerWidth - 224),
                  ),
                  y: Math.max(
                    8,
                    Math.min(event.clientY, window.innerHeight - 300),
                  ),
                });
              }}
            />
          ) : (
            <div className="chart-empty">
              {empty ?? (
                <Empty title="Waiting for market data">
                  Candles appear when this market has an available price feed.
                </Empty>
              )}
            </div>
          )}
        </div>
      </div>
      <div className="chart-bottom">
        <span role="status">
          {!prices.length ? "No candles" : tool === "level"
            ? "Click the chart to place a level"
            : (source ??
              (sample
                ? "Model candles, nothing settles"
                : "Meteora OHLCV"))}
          {prices.length ? " (UTC)" : ""}
        </span>
        <button
          type="button"
          disabled={disabled}
          onClick={() => api.current?.timeScale().fitContent()}
        >
          Fit
        </button>
        <button
          type="button"
          disabled={disabled}
          aria-pressed={log}
          onClick={() => setLog(!log)}
        >
          Log
        </button>
        <button
          type="button"
          disabled={disabled}
          aria-pressed={auto}
          onClick={() => setAuto(!auto)}
        >
          Auto
        </button>
      </div>
      {menu && (
        <div
          ref={menuRef}
          className="chart-context-menu"
          role="dialog"
          aria-label="Chart options"
          style={{ left: menu.x, top: menu.y }}
        >
          <button
            type="button"
            onClick={() => {
              api.current?.timeScale().fitContent();
              setMenu(undefined);
            }}
          >
            Reset chart view
          </button>
          <button
            type="button"
            onClick={() => {
              setTool("level");
              setMenu(undefined);
            }}
          >
            Add horizontal level
          </button>
          <button
            type="button"
            disabled={!levels.length}
            onClick={() => {
              setLevels([]);
              setMenu(undefined);
            }}
          >
            Remove all levels
          </button>
          <button
            type="button"
            onClick={() => {
              setLine(!line);
              setMenu(undefined);
            }}
          >
            {line ? "Candlesticks" : "Line chart"}
          </button>
          <button
            type="button"
            onClick={() => {
              setLog(!log);
              setMenu(undefined);
            }}
          >
            {log ? "Linear scale" : "Logarithmic scale"}
          </button>
          <button
            type="button"
            onClick={() => {
              setVolume(!volume);
              setMenu(undefined);
            }}
          >
            {volume ? "Hide volume" : "Show volume"}
          </button>
        </div>
      )}
    </section>
  );
}
