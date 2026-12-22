// Everything with a limit on the left; the wall, or one limit, on the right.
import { useState } from "react";

import { refresh } from "./telemetry/feed";
import { ago } from "./telemetry/format";
import { LimitDetail } from "./token/LimitDetail";
import { LimitList } from "./token/LimitList";
import { flags, limits } from "./token/model";
import { TokenWall } from "./token/TokenWall";
import type { TokenSection } from "./token/types";
import { HubSegmented } from "./ui";
import { usePage } from "./wall/usePage";
import { WallPage } from "./wall/WallPage";

const RANGES = [1, 3, 7, 14, 30] as const;

export function TokenControlPage() {
  const [days, setDays] = useState(7);
  const [selected, setSelected] = useState<string | null>(null);
  // On a phone the list is the first screen; a chosen limit (or Everything) replaces it.
  const [opened, setOpened] = useState(false);
  const { data, notices, checkedAt, now } = usePage<TokenSection>(`/api/page/tokens?days=${days}`);
  const list = data ? limits(data) : [];
  const limit = list.find((l) => l.key === selected) ?? null;
  const select = (key: string | null) => {
    setSelected(key);
    setOpened(true);
  };

  return (
    <WallPage
      page="token-control"
      title="Token Control"
      controls={
        <HubSegmented
          value={days}
          onChange={setDays}
          options={RANGES.map((value) => ({ value, label: `${value}d` }))}
        />
      }
      onRefresh={refresh}
      notices={notices}
      list={data ? <LimitList limits={list} selected={selected} onSelect={select} /> : undefined}
      opened={opened}
      onBack={() => setOpened(false)}
      footer={
        data ? (
          <>
            <span>checked {ago(checkedAt, now)} ago</span>
            <span>
              limits ledger{" "}
              {data.budget.generatedAt
                ? `${ago(Date.parse(data.budget.generatedAt), now)} ago`
                : "never"}
            </span>
          </>
        ) : undefined
      }
    >
      {!data ? (
        <p className="p-6 text-sm text-muted-foreground">Reading limits and usage…</p>
      ) : limit ? (
        <LimitDetail key={limit.key} limit={limit} data={data} now={now} />
      ) : (
        <TokenWall
          data={data}
          days={days}
          limits={list}
          flags={flags(data, list, select)}
          now={now}
          onSelect={select}
        />
      )}
    </WallPage>
  );
}
