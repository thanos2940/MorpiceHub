import {
  createContext,
  forwardRef,
  useContext,
  type ButtonHTMLAttributes,
} from "react";

export const ChatBusyContext = createContext<boolean>(false);
ChatBusyContext.displayName = "ChatBusyContext";

export function useChatBusy(): boolean {
  return useContext(ChatBusyContext);
}

export type ChatActionButtonProps = ButtonHTMLAttributes<HTMLButtonElement>;

export const ChatActionButton = forwardRef<HTMLButtonElement, ChatActionButtonProps>(
  function ChatActionButton({ disabled, type = "button", ...props }, ref) {
    const busy = useContext(ChatBusyContext);
    return <button ref={ref} type={type} disabled={Boolean(disabled) || busy} {...props} />;
  },
);
