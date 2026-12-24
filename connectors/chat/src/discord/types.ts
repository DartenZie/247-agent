/** The parts of Discord's API objects the backend reads. Ids are snowflakes: always strings. */

export interface DcUser {
  id: string;
  username: string;
  global_name?: string | null;
  bot?: boolean;
  system?: boolean;
}

export interface DcMember {
  nick?: string | null;
  user?: DcUser;
}

export interface DcButton {
  type: number;
  style?: number;
  label?: string;
  custom_id?: string;
}

export interface DcActionRow {
  type: number;
  components?: DcButton[];
}

export interface DcMessage {
  id: string;
  channel_id: string;
  author: DcUser;
  /** Only on a gateway event from a server. */
  member?: DcMember;
  webhook_id?: string;
  content: string;
  timestamp: string;
  type: number;
  message_reference?: { type?: number; message_id?: string };
  /** What a forward carries: a copy without its author. */
  message_snapshots?: { message: { content?: string } }[];
  components?: DcActionRow[];
}

export interface DcInteraction {
  id: string;
  application_id: string;
  type: number;
  /** A credential: whoever has it can answer the interaction. */
  token: string;
  channel_id?: string;
  data?: { custom_id?: string };
  /** In a server. */
  member?: DcMember;
  /** In a DM. */
  user?: DcUser;
  message?: { id: string };
}
