import {
  createContext,
  type ReactNode,
  useCallback,
  useContext,
  useState,
} from "react";

type ActivityTarget = {
  node: HTMLDivElement;
  botId: string;
  channelId: string;
  drawer: boolean;
};

export const ActivityTargetContext = createContext<ActivityTarget | null>(null);
const RegisterTarget = createContext<(target: ActivityTarget | null) => void>(
  () => {},
);

/** 会话直接把已有的回合投影到右栏。外壳只关心挂载位置，流式消息留在会话树内。 */
export function ActivityOutletProvider({ children }: { children: ReactNode }) {
  const [target, register] = useState<ActivityTarget | null>(null);
  return (
    <RegisterTarget value={register}>
      <ActivityTargetContext value={target}>{children}</ActivityTargetContext>
    </RegisterTarget>
  );
}

export function ActivityOutlet({
  botId,
  channelId,
  drawer,
}: Omit<ActivityTarget, "node">) {
  const register = useContext(RegisterTarget);
  const attach = useCallback(
    (node: HTMLDivElement | null) => {
      register(node ? { node, botId, channelId, drawer } : null);
    },
    [register, botId, channelId, drawer],
  );
  return <div className="rail-activity-target" ref={attach} />;
}
