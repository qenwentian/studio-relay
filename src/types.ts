export interface BridgeCommand {
  id: string;
  op: string;
  payload: Record<string, unknown>;
}

export interface BridgeResult {
  id: string;
  ok: boolean;
  data?: unknown;
  error?: string;
}

export interface StudioHeartbeat {
  placeName: string;
  placeId: number;
  sessionId?: string;
  studioVersion?: string;
  userId?: number;
}

export interface StudioStatus {
  connected: boolean;
  placeName?: string;
  placeId?: number;
  sessionId?: string;
  studioVersion?: string;
  lastHeartbeatMs?: number;
  ageMs?: number;
  pendingCommands: number;
  inFlightCommands: number;
}

export interface CapturedViewport {
  base64: string;
  mimeType: "image/png";
  width: number;
  height: number;
  method: "print_window" | "copy_from_screen";
  cropped: boolean;
}

export interface CaptureOptions {
  maxWidth?: number;
  viewportSize?: [number, number];
  titleHint?: string;
}
