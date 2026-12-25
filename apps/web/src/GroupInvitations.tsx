import { useEffect, useState } from "react";
import { api } from "./api";
import RealtimeCall from "./RealtimeCall";

type Invite = { id: string; groupId: string; title: string; caller: string; recording: number; agentId: string };

export default function GroupInvitations({ userId }: { userId: string }) {
  const [invite, setInvite] = useState<Invite>();
  const [accepted, setAccepted] = useState<Invite>();
  useEffect(() => {
    if (accepted) return;
    let disposed = false;
    let timer = 0;
    async function refresh() {
      try {
        const { calls } = await api<{ calls: Invite[] }>("/api/v1/realtime/invitations");
        if (!disposed) setInvite(document.querySelector(".call-overlay") ? undefined :
          calls.find(c => !sessionStorage.getItem(`declined:${userId}:${c.id}`)));
      } catch { if (!disposed) setInvite(undefined); }
      if (!disposed) timer = window.setTimeout(refresh, 3000);
    }
    void refresh();
    return () => { disposed = true; window.clearTimeout(timer); };
  }, [accepted, userId]);
  if (accepted) return <RealtimeCall scope="group" targetId={accepted.groupId} initialCallId={accepted.id}
    agentName={accepted.title} currentUserId={userId} onClose={() => setAccepted(undefined)} />;
  if (!invite) return null;
  return <div className="group-invite" role="alertdialog" aria-label="群通话邀请">
    <b>{invite.caller} 邀请你加入「{invite.title}」的群通话</b>
    <p>同意后开启麦克风，摄像头默认关闭。{invite.agentId && "智能体将参与对话。"}{!!invite.recording && "本次通话将录制。"}</p>
    <button onClick={() => { sessionStorage.setItem(`declined:${userId}:${invite.id}`, "1"); setInvite(undefined); }}>拒绝</button>{" "}
    <button className="primary" onClick={() => { setAccepted(invite); setInvite(undefined); }}>同意</button>
  </div>;
}
