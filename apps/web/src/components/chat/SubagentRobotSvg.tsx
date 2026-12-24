import { useId } from "react";

import { observeVisibleAnimation } from "~/lib/visibleAnimation";
import type { SubagentRobotBrand, SubagentRobotPose } from "./subagentRobotDock.logic";

interface CozyRobotPalette {
  readonly stops: ReadonlyArray<readonly [string, string]>;
  readonly diagonal?: boolean;
  readonly rim: string;
  readonly earFill: string;
  readonly neckFill: string;
  readonly neckAccent: string;
  readonly faceFill: string;
  readonly eyeFill: string;
  readonly blushFill: string;
  readonly sleepingEyes: string;
  readonly antennaTip: string;
}

const COZY_PALETTES: Record<SubagentRobotBrand, CozyRobotPalette> = {
  // Google -> Cozy pastel sky blue
  google: {
    stops: [
      ["0%", "#d6ecff"],
      ["50%", "#a5d3ff"],
      ["100%", "#82befc"],
    ],
    rim: "#6aa7ec",
    earFill: "#94c6fb",
    neckFill: "#89bdf7",
    neckAccent: "#cde6ff",
    faceFill: "#25344d",
    eyeFill: "#e0f2fe",
    blushFill: "#f9a8d4",
    sleepingEyes: "#bae6fd",
    antennaTip: "#e0f2fe",
  },
  // Claude -> Cozy pastel peach / apricot orange
  claude: {
    stops: [
      ["0%", "#ffe2c6"],
      ["50%", "#ffc192"],
      ["100%", "#f7a472"],
    ],
    rim: "#e48c59",
    earFill: "#fab484",
    neckFill: "#f4a97b",
    neckAccent: "#ffe4cc",
    faceFill: "#3b2822",
    eyeFill: "#fff3e4",
    blushFill: "#fda4af",
    sleepingEyes: "#fed7aa",
    antennaTip: "#fff1de",
  },
  // OpenAI -> Cozy pastel pearl / cloud silver
  openai: {
    stops: [
      ["0%", "#f8fafc"],
      ["52%", "#e5ebf3"],
      ["100%", "#cfd8e4"],
    ],
    rim: "#aebbc9",
    earFill: "#dbe3ed",
    neckFill: "#d3dce7",
    neckAccent: "#f1f5f9",
    faceFill: "#2d3544",
    eyeFill: "#f8fafc",
    blushFill: "#f5c2d7",
    sleepingEyes: "#e2e8f0",
    antennaTip: "#ffffff",
  },
  // Ember -> Cozy pastel sherbet rainbow (distinct soft macaron bands)
  ember: {
    stops: [
      ["0%", "#ffa3be"],
      ["20%", "#ffc48c"],
      ["42%", "#fde68a"],
      ["64%", "#86efac"],
      ["82%", "#93c5fd"],
      ["100%", "#d8b4fe"],
    ],
    diagonal: true,
    rim: "#b48ee8",
    earFill: "#d8b4fe",
    neckFill: "#c4b5fd",
    neckAccent: "#f5ecff",
    faceFill: "#2d2442",
    eyeFill: "#fffbeb",
    blushFill: "#fda4af",
    sleepingEyes: "#f3e8ff",
    antennaTip: "#fde68a",
  },
  // Grok -> Soft cozy misty slate
  grok: {
    stops: [
      ["0%", "#d4d4dc"],
      ["52%", "#b4b4c0"],
      ["100%", "#9a9aa8"],
    ],
    rim: "#7f7f8e",
    earFill: "#a8a8b6",
    neckFill: "#9e9ead",
    neckAccent: "#e4e4ec",
    faceFill: "#272730",
    eyeFill: "#f4f4f8",
    blushFill: "#f5b8c8",
    sleepingEyes: "#d4d4de",
    antennaTip: "#f4f4f8",
  },
  // GLM -> Cozy pastel sage mint
  glm: {
    stops: [
      ["0%", "#d4f7e6"],
      ["52%", "#a2e8c8"],
      ["100%", "#7ed9b1"],
    ],
    rim: "#5ec298",
    earFill: "#8ee0bc",
    neckFill: "#83d8b3",
    neckAccent: "#d9faea",
    faceFill: "#1f3a32",
    eyeFill: "#ecfdf5",
    blushFill: "#f9b4c4",
    sleepingEyes: "#a7f3d0",
    antennaTip: "#d1fae5",
  },
  // Qwen / DeepSeek / other -> Cozy pastel lavender
  violet: {
    stops: [
      ["0%", "#eadcff"],
      ["52%", "#d0b5ff"],
      ["100%", "#b795fa"],
    ],
    rim: "#9b78e3",
    earFill: "#c4a6fc",
    neckFill: "#bc9df8",
    neckAccent: "#f1e8ff",
    faceFill: "#2d2445",
    eyeFill: "#f5f3ff",
    blushFill: "#f9a8d4",
    sleepingEyes: "#ddd6fe",
    antennaTip: "#f3e8ff",
  },
  // Neutral fallback -> Soft cozy warm pebble
  neutral: {
    stops: [
      ["0%", "#e6eaf0"],
      ["52%", "#ccd4df"],
      ["100%", "#b5c0ce"],
    ],
    rim: "#96a3b5",
    earFill: "#c2cbd7",
    neckFill: "#bac4d2",
    neckAccent: "#edf1f6",
    faceFill: "#2c3442",
    eyeFill: "#f1f5f9",
    blushFill: "#f5b8c8",
    sleepingEyes: "#cbd5e1",
    antennaTip: "#f1f5f9",
  },
};

const FACE_TOKENS = {
  highlight: "#ffffff",
  failedEyes: "#fda4af",
  attentionTip: "#7dd3fc",
} as const;

export function SubagentRobotSvg(props: {
  readonly brand: SubagentRobotBrand;
  readonly pose: SubagentRobotPose;
  readonly needsAttention?: "approval" | "user_input" | null;
  readonly grooveDelaySeconds?: number;
  readonly className?: string;
}) {
  const gradientId = useId();
  const palette = COZY_PALETTES[props.brand];
  const tipFill = props.needsAttention
    ? FACE_TOKENS.attentionTip
    : props.pose === "failed"
      ? FACE_TOKENS.failedEyes
      : palette.antennaTip;

  const animated = props.pose === "running" || props.pose === "waiting";

  return (
    <svg
      ref={animated ? observeVisibleAnimation : undefined}
      viewBox="0 0 42 43"
      width="38"
      height="39"
      aria-hidden="true"
      className={
        props.className ? `block overflow-visible ${props.className}` : "block overflow-visible"
      }
    >
      <defs>
        <linearGradient
          id={gradientId}
          x1="0%"
          y1="0%"
          x2={palette.diagonal ? "100%" : "18%"}
          y2="100%"
        >
          {palette.stops.map(([offset, color]) => (
            <stop key={offset} offset={offset} stopColor={color} />
          ))}
        </linearGradient>
      </defs>

      {/* Cozy rounded neck poking smoothly up from the top edge of the composer */}
      <g>
        <rect
          x="17"
          y="29"
          width="8"
          height="14"
          rx="3"
          fill={palette.neckFill}
          stroke={palette.rim}
          strokeWidth="1"
        />
        <line
          x1="18.8"
          y1="33.4"
          x2="23.2"
          y2="33.4"
          stroke={palette.neckAccent}
          strokeWidth="1.15"
          strokeLinecap="round"
          strokeOpacity="0.72"
        />
        <line
          x1="18.8"
          y1="36.4"
          x2="23.2"
          y2="36.4"
          stroke={palette.neckAccent}
          strokeWidth="1.1"
          strokeLinecap="round"
          strokeOpacity="0.48"
        />
        <rect
          x="15.2"
          y="27.8"
          width="11.6"
          height="3.2"
          rx="1.6"
          fill={palette.earFill}
          stroke={palette.rim}
          strokeWidth="0.95"
        />
      </g>

      {/* Cozy head group gently bobbing & swaying from the neck joint */}
      <g
        className="t3-subagent-robot-head"
        data-pose={props.pose}
        style={
          props.pose === "running" && props.grooveDelaySeconds !== undefined
            ? { animationDelay: `${props.grooveDelaySeconds}s` }
            : undefined
        }
      >
        {/* Cute short soft antenna + round pom-pom bobble */}
        <line
          x1="21"
          y1="5.2"
          x2="21"
          y2="8.4"
          stroke={palette.rim}
          strokeWidth="1.6"
          strokeLinecap="round"
        />
        <circle
          cx="21"
          cy="4.1"
          r="2.2"
          fill={tipFill}
          stroke={palette.rim}
          strokeWidth="1"
          fillOpacity={props.pose === "sleeping" ? 0.65 : 1}
        />

        {/* Soft plush rounded earmuff pods */}
        <rect
          x="3.6"
          y="14.6"
          width="4.2"
          height="8.6"
          rx="2.1"
          fill={palette.earFill}
          stroke={palette.rim}
          strokeWidth="1"
        />
        <rect
          x="34.2"
          y="14.6"
          width="4.2"
          height="8.6"
          rx="2.1"
          fill={palette.earFill}
          stroke={palette.rim}
          strokeWidth="1"
        />

        {/* Plush rounded squircle head */}
        <rect
          x="6.4"
          y="7.6"
          width="29.2"
          height="22.2"
          rx="9.2"
          fill={`url(#${gradientId})`}
          stroke={palette.rim}
          strokeWidth="1.15"
        />

        {/* Soft creamy top sheen */}
        <path
          d="M 13.5 9.8 Q 21 8.8 28.5 9.8"
          fill="none"
          stroke={FACE_TOKENS.highlight}
          strokeWidth="1.4"
          strokeLinecap="round"
          strokeOpacity="0.58"
        />

        {/* Cozy recessed friendly face screen */}
        <rect
          x="10.2"
          y="11.8"
          width="21.6"
          height="14.6"
          rx="6.2"
          fill={palette.faceFill}
          stroke={palette.rim}
          strokeOpacity="0.4"
          strokeWidth="0.85"
        />

        {/* Face expressions */}
        {props.pose === "running" ? (
          <g>
            {/* Friendly round beaming eyes + sparkle catchlights */}
            <circle cx="15.8" cy="18.3" r="2.2" fill={palette.eyeFill} />
            <circle cx="26.2" cy="18.3" r="2.2" fill={palette.eyeFill} />
            <circle cx="15" cy="17.5" r="0.75" fill={FACE_TOKENS.highlight} />
            <circle cx="25.4" cy="17.5" r="0.75" fill={FACE_TOKENS.highlight} />
            {/* Cozy pastel blush cheeks */}
            <ellipse
              cx="13.2"
              cy="21.2"
              rx="1.65"
              ry="0.95"
              fill={palette.blushFill}
              fillOpacity="0.52"
            />
            <ellipse
              cx="28.8"
              cy="21.2"
              rx="1.65"
              ry="0.95"
              fill={palette.blushFill}
              fillOpacity="0.52"
            />
            {/* Gentle tiny happy smile */}
            <path
              d="M 19.2 21.1 Q 21 22.7 22.8 21.1"
              fill="none"
              stroke={palette.eyeFill}
              strokeWidth="1.35"
              strokeLinecap="round"
              strokeOpacity="0.88"
            />
          </g>
        ) : props.pose === "waiting" ? (
          /* Soft whole-fascia buffering / refreshing ring */
          <g>
            <circle
              cx="21"
              cy="19.1"
              r="4.7"
              fill="none"
              stroke={palette.eyeFill}
              strokeWidth="1.8"
              strokeOpacity="0.22"
            />
            <g className="t3-subagent-robot-buffer">
              <path
                d="M 21 14.4 A 4.7 4.7 0 1 1 16.5 20.5"
                fill="none"
                stroke={props.brand === "ember" ? `url(#${gradientId})` : palette.eyeFill}
                strokeWidth="2.05"
                strokeLinecap="round"
              />
              <path
                d="M 20.1 12.75 L 22.5 14.4 L 20.0 15.95"
                fill="none"
                stroke={props.brand === "ember" ? `url(#${gradientId})` : palette.eyeFill}
                strokeWidth="1.5"
                strokeLinecap="round"
                strokeLinejoin="round"
              />
            </g>
          </g>
        ) : props.pose === "failed" ? (
          <g stroke={FACE_TOKENS.failedEyes} strokeWidth="1.85" strokeLinecap="round">
            <line x1="14.2" y1="16.8" x2="17.8" y2="20.4" />
            <line x1="17.8" y1="16.8" x2="14.2" y2="20.4" />
            <line x1="24.2" y1="16.8" x2="27.8" y2="20.4" />
            <line x1="27.8" y1="16.8" x2="24.2" y2="20.4" />
            <path
              d="M 19.3 22.3 Q 21 21.2 22.7 22.3"
              fill="none"
              strokeWidth="1.3"
              strokeOpacity="0.8"
            />
          </g>
        ) : (
          /* Sleeping: sweet calmly closed eyes + cozy blush */
          <g>
            <g
              fill="none"
              stroke={palette.sleepingEyes}
              strokeWidth="2"
              strokeLinecap="round"
              strokeOpacity="0.95"
            >
              <path d="M 13.4 18.8 Q 16 21.6 18.6 18.8" />
              <path d="M 23.4 18.8 Q 26 21.6 28.6 18.8" />
            </g>
            <ellipse
              cx="13.4"
              cy="21.6"
              rx="1.55"
              ry="0.88"
              fill={palette.blushFill}
              fillOpacity="0.45"
            />
            <ellipse
              cx="28.6"
              cy="21.6"
              rx="1.55"
              ry="0.88"
              fill={palette.blushFill}
              fillOpacity="0.45"
            />
          </g>
        )}
      </g>
    </svg>
  );
}
