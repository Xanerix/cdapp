import { invoke, invokeOopz, withOptional } from "./invoke";

export type KookInviteDefaults = {
  duration: number;
  settingTimes: number;
  saveAsDefault: boolean;
};

export type KookInviteCreateReq = {
  guildId: string;
  channelId?: string;
  duration: number;
  settingTimes: number;
  saveAsDefault?: boolean;
};

export type KookInviteCreated = {
  url: string;
  urlCode: string;
  remainExpTime: number;
  remainTimes: number;
};

export type KookInviteGuildItem = {
  id: string;
  name: string;
  icon: string;
  defaultChannelId: string;
};

export type KookInviteSendReq = {
  guildId: string;
  targetId: string;
  inviteCode?: string;
  contextGuildId?: string;
};

export type KookInviteUserDto = {
  id: string;
  username: string;
  nickname: string;
  identifyNum: string;
  avatar: string;
  bot: boolean;
};

export type KookInviteItem = {
  urlCode: string;
  url: string;
  guildId: string;
  guildName: string;
  channelId: string;
  channelName: string;
  inviteType: number;
  status: number;
  expireTime: number;
  remainingTimes: number;
  usingTimes: number;
  duration: number;
  inviteesCount: number;
  createdAt: number;
  user: KookInviteUserDto;
};

export type KookInviteListPage = {
  items: KookInviteItem[];
  page: number;
  pageTotal: number;
  pageSize: number;
  total: number;
  inviteesStartTime: number;
};

export type KookInviteeItem = {
  showName: string;
  status: number;
  joinedTime: number;
  activeTime: number;
};

export type KookInviteesPage = {
  items: KookInviteeItem[];
  page: number;
  pageTotal: number;
  pageSize: number;
  total: number;
  count: number;
  keepCount: number;
  lossCount: number;
};

export type KookInvitePreview = {
  valid: boolean;
  expired: boolean;
  message: string;
  code: string;
  targetType: string;
  guildId: string;
  guildName: string;
  guildIcon: string;
  defaultChannelId: string;
  channelId: string;
  channelName: string;
  channelType: number | null;
  onlineCount?: number | null;
  memberCount?: number | null;
  joined: boolean;
  inviterName: string;
  inviterAvatar: string;
};

export type KookInviteAccepted = {
  guildId: string;
  guildName: string;
  joined: boolean;
  result: string;
};

export type OopzInviteGenerated = {
  url: string;
  code: string;
};

export type OopzFriendItem = {
  id: string;
  username: string;
  nickname: string;
  identifyNum: string;
  avatar: string;
  online: boolean;
};

export type OopzInvitePreview = {
  valid: boolean;
  expired: boolean;
  code: string;
  itemType: string;
  areaId: string;
  areaName: string;
  areaAvatar: string;
  banner: string;
  desc: string;
  channelId: string;
  channelName: string;
  channelType: string;
  onlineCount?: number | null;
  memberCount?: number | null;
};

export const kookInviteDefaults = () => invoke<KookInviteDefaults>("kook_invite_defaults");

export const kookInviteCreate = (req: KookInviteCreateReq) =>
  invoke<KookInviteCreated>("kook_invite_create", { req });

export const kookInvitableGuilds = () => invoke<KookInviteGuildItem[]>("kook_invitable_guilds");

export const kookInviteSend = (req: KookInviteSendReq) =>
  invoke<void>("kook_invite_send", { req });

export const kookInviteList = (guildId: string, page?: number) =>
  invoke<KookInviteListPage>("kook_invite_list", withOptional({ guildId }, { page }));

export const kookInviteInvitees = (
  urlCode: string,
  guildId: string,
  page?: number,
  status?: number | null,
) =>
  invoke<KookInviteesPage>(
    "kook_invite_invitees",
    withOptional({ urlCode, guildId }, { page, status: status ?? undefined }),
  );

export const kookInviteDelete = (urlCode: string, guildId: string, channelId?: string) =>
  invoke<void>(
    "kook_invite_delete",
    withOptional({ urlCode, guildId }, { channelId: channelId || undefined }),
  );

export const kookInvitePreview = (code: string) =>
  invoke<KookInvitePreview>("kook_invite_preview", { code });

export const kookInviteAccept = (code: string) =>
  invoke<KookInviteAccepted>("kook_invite_accept", { code });

export const oopzInviteGenerate = (area: string, channel?: string) =>
  invokeOopz<OopzInviteGenerated>(
    "oopz_invite_generate",
    withOptional({ area }, { channel: channel || undefined }),
  );

export const oopzFriends = () => invokeOopz<OopzFriendItem[]>("oopz_friends");

export const oopzInviteDetail = (code: string) =>
  invokeOopz<OopzInvitePreview>("oopz_invite_detail", { code });

export const oopzInviteAccept = (area: string) =>
  invokeOopz<void>("oopz_invite_accept", { area });

export const inviteApi = {
  kookInviteDefaults,
  kookInviteCreate,
  kookInvitableGuilds,
  kookInviteSend,
  kookInviteList,
  kookInviteInvitees,
  kookInviteDelete,
  kookInvitePreview,
  kookInviteAccept,
  oopzInviteGenerate,
  oopzFriends,
  oopzInviteDetail,
  oopzInviteAccept,
};
