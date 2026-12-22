// The two things that can be changed here: where work goes first, and how full each machine may get.
import { ArrowDownIcon, ArrowUpIcon } from "lucide-react";
import { useState } from "react";

import { cn } from "../../../lib/utils";
import { Button } from "../../ui/button";
import { Switch } from "../../ui/switch";
import { hubPut, isHubProxied } from "../hubApi";
import { Panel } from "../telemetry/bits";
import { Note } from "../telemetry/charts";
import { TextButton } from "../wall/parts";
import { orderName } from "./model";
import type { ComputeSection, GuardLimits } from "./types";

const HOSTS = [
  ["pc", "Jon's PC"],
  ["contabo", "Contabo"],
  ["vps", "dev-box"],
  ["cloud", "Cloud"],
] as const;

const CAPS: Array<[keyof GuardLimits, string]> = [
  ["cpuCapPct", "Processor cap"],
  ["ramCapPct", "Memory cap"],
  ["spillCpuPct", "Spill at processor"],
  ["spillRamPct", "Spill at memory"],
  ["threadCapPct", "Thread cap"],
];

function useSave(onChanged: () => void) {
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const save = async (path: string, body: unknown, done: () => void) => {
    setSaving(true);
    setMessage(null);
    try {
      await hubPut(path, body);
      done();
      setMessage("Saved");
      onChanged();
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Could not save");
    }
    setSaving(false);
  };
  return { saving, message, save };
}

export function Routing({ data, onChanged }: { data: ComputeSection; onChanged: () => void }) {
  const [draft, setDraft] = useState<{ order: string[]; disabled: string[] } | null>(null);
  const { saving, message, save } = useSave(onChanged);
  const readOnly = isHubProxied();
  if (!data.routing) return null;
  const order = draft?.order ?? data.routing.cpuOrder;
  const disabled = draft?.disabled ?? data.routing.disabled;
  const edit = (next: Partial<{ order: string[]; disabled: string[] }>) =>
    setDraft({ order, disabled, ...next });
  const move = (from: number, to: number) => {
    const next = [...order];
    [next[from], next[to]] = [next[to]!, next[from]!];
    edit({ order: next });
  };
  return (
    <Panel title="Where work goes first" right={message ?? (readOnly ? "change it on the PC" : "")}>
      <ol data-signal="compute.routing" data-filled="true" className="text-2xs">
        {order.map((id, i) => {
          const off = disabled.includes(id);
          return (
            <li key={id} className="flex items-center gap-2 border-t border-border py-0.5">
              <span className="w-4 text-muted-foreground">{i + 1}</span>
              <span
                className={cn(
                  "min-w-0 flex-1 truncate",
                  off && "text-muted-foreground line-through",
                )}
              >
                {orderName(id)}
              </span>
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={`Move ${orderName(id)} up`}
                disabled={readOnly || i === 0}
                onClick={() => move(i, i - 1)}
              >
                <ArrowUpIcon />
              </Button>
              <Button
                size="icon-xs"
                variant="ghost"
                aria-label={`Move ${orderName(id)} down`}
                disabled={readOnly || i === order.length - 1}
                onClick={() => move(i, i + 1)}
              >
                <ArrowDownIcon />
              </Button>
              <Switch
                aria-label={`Use ${orderName(id)}`}
                disabled={readOnly}
                checked={!off}
                onCheckedChange={(on) =>
                  edit({ disabled: on ? disabled.filter((x) => x !== id) : [...disabled, id] })
                }
              />
            </li>
          );
        })}
      </ol>
      <Note>
        Graphics order:{" "}
        {data.routing.gpuOrder.length
          ? data.routing.gpuOrder.map(orderName).join(", ")
          : "built in"}
      </Note>
      {draft ? (
        <div className="flex gap-2">
          <TextButton
            disabled={saving}
            onClick={() =>
              void save(
                "/api/compute/routing",
                { cpuOrder: order, gpuOrder: data.routing!.gpuOrder, disabled },
                () => setDraft(null),
              )
            }
          >
            {saving ? "Saving" : "Save order"}
          </TextButton>
          <TextButton onClick={() => setDraft(null)}>Discard</TextButton>
        </div>
      ) : null}
    </Panel>
  );
}

export function Caps({
  data,
  only,
  onChanged,
}: {
  data: ComputeSection;
  only?: string | null;
  onChanged: () => void;
}) {
  const [draft, setDraft] = useState<Record<string, GuardLimits> | null>(null);
  const { saving, message, save } = useSave(onChanged);
  const readOnly = isHubProxied();
  const hosts = draft ?? data.guard?.hosts;
  if (!hosts) return null;
  const shown = HOSTS.filter(([key]) => hosts[key] && (!only || key === only));
  if (!shown.length) return null;
  return (
    <Panel
      title="How full each machine may get"
      right={
        message ??
        (readOnly ? "change it on the PC" : `guard is ${data.guard?.normalizerMode ?? "–"}`)
      }
    >
      <table data-signal="compute.guard" data-filled="true" className="w-full text-3xs">
        <thead className="text-muted-foreground">
          <tr>
            <th className="text-left font-medium">Limit, %</th>
            {shown.map(([key, name]) => (
              <th key={key} className="text-right font-medium">
                {name}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {CAPS.map(([field, label]) => (
            <tr key={field} className="border-t border-border">
              <td className="py-0.5">{label}</td>
              {shown.map(([key, name]) => (
                <td key={key} className="text-right">
                  <input
                    type="number"
                    aria-label={`${name} ${label}`}
                    min={20}
                    max={100}
                    disabled={readOnly}
                    value={hosts[key]![field]}
                    onChange={(event) =>
                      setDraft({
                        ...hosts,
                        [key]: { ...hosts[key]!, [field]: Number(event.target.value) },
                      })
                    }
                    className="w-12 rounded-sm border border-border bg-background px-1 text-right text-3xs disabled:border-transparent"
                  />
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {data.guard?.pinnedLocal?.length ? (
        <Note>Always runs on the PC: {data.guard.pinnedLocal.join(", ")}</Note>
      ) : null}
      {draft ? (
        <div className="flex gap-2">
          <TextButton
            disabled={saving}
            onClick={() =>
              void save("/api/compute/guard", { ...data.guard, hosts: draft }, () => setDraft(null))
            }
          >
            {saving ? "Saving" : "Save limits"}
          </TextButton>
          <TextButton onClick={() => setDraft(null)}>Discard</TextButton>
        </div>
      ) : null}
    </Panel>
  );
}
