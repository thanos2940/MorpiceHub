import react from "@vitejs/plugin-react";
import { createServer } from "vite";

const port = Number(process.env.PROFILER_PORT || 4181);

/**
 * Test-only Vite plugin that wraps ChatPage, ChatComposer, ChatHistorySidebar,
 * ChatHistorySheet, and MessageBubble render bodies in real React.Profiler
 * elements so Playwright tests can assert exact React commit counts and
 * actualDuration without modifying production source files.
 */
function reactProfilerPlugin() {
  return {
    name: "morpicehub-react-profiler-test",
    enforce: "pre",
    transform(code, id) {
      if (!id.endsWith("/src/pages/Chat.tsx")) return null;

      let out = code;

      // Import Profiler from react
      out = out.replace(
        'import {\n  Suspense,',
        'import {\n  Profiler,\n  Suspense,',
      );

      // Wrap ChatPage return JSX
      out = out.replace(
        '  return (\n    <div className="relative flex min-h-0 flex-1 flex-col">',
        '  return (\n    <Profiler id="ChatPage" onRender={(...a) => (window as unknown as { __ON_PROFILER__?: (...args: unknown[]) => void }).__ON_PROFILER__?.(...a)}>\n    <div className="relative flex min-h-0 flex-1 flex-col">',
      );
      out = out.replace(
        '        />\n      </div>\n    </div>\n  );\n});\n\nexport default ChatPage;',
        '        />\n      </div>\n    </div>\n    </Profiler>\n  );\n});\n\nexport default ChatPage;',
      );

      // Wrap ChatHistorySidebar return JSX
      out = out.replace(
        '  return (\n    <SidebarSlot>',
        '  return (\n    <Profiler id="ChatHistorySidebar" onRender={(...a) => (window as unknown as { __ON_PROFILER__?: (...args: unknown[]) => void }).__ON_PROFILER__?.(...a)}>\n    <SidebarSlot>',
      );
      out = out.replace(
        '      </div>\n    </SidebarSlot>\n  );\n});',
        '      </div>\n    </SidebarSlot>\n    </Profiler>\n  );\n});',
      );

      // Wrap ChatHistorySheet return JSX
      out = out.replace(
        '  return (\n    <Sheet open={open} onClose={onClose} title={t("chat.history")}>',
        '  return (\n    <Profiler id="ChatHistorySheet" onRender={(...a) => (window as unknown as { __ON_PROFILER__?: (...args: unknown[]) => void }).__ON_PROFILER__?.(...a)}>\n    <Sheet open={open} onClose={onClose} title={t("chat.history")}>',
      );
      out = out.replace(
        '      ) : null}\n    </Sheet>\n  );\n});',
        '      ) : null}\n    </Sheet>\n    </Profiler>\n  );\n});',
      );

      // Wrap ChatComposer thread return JSX
      out = out.replace(
        '    return (\n      <form\n        onSubmit={(event) => {\n          event.preventDefault();\n          submitCurrent();\n        }}\n        className="mx-auto flex w-full max-w-3xl',
        '    return (\n      <Profiler id="ChatComposer" onRender={(...a) => (window as unknown as { __ON_PROFILER__?: (...args: unknown[]) => void }).__ON_PROFILER__?.(...a)}>\n      <form\n        onSubmit={(event) => {\n          event.preventDefault();\n          submitCurrent();\n        }}\n        className="mx-auto flex w-full max-w-3xl',
      );
      out = out.replace(
        '          </button>\n        )}\n      </form>\n    );\n  }),\n);',
        '          </button>\n        )}\n      </form>\n      </Profiler>\n    );\n  }),\n);',
      );

      // Wrap MessageBubble user & assistant returns
      out = out.replace(
        '  if (message.role === "user") {\n    return (\n      <motion.div',
        '  if (message.role === "user") {\n    return (\n      <Profiler id="MessageBubble:historical" onRender={(...a) => (window as unknown as { __ON_PROFILER__?: (...args: unknown[]) => void }).__ON_PROFILER__?.(...a)}>\n      <motion.div',
      );
      out = out.replace(
        '          </div>\n        )}\n      </motion.div>\n    );\n  }',
        '          </div>\n        )}\n      </motion.div>\n      </Profiler>\n    );\n  }',
      );
      out = out.replace(
        '  return (\n    <motion.div\n      initial={{ opacity: 0, y: 8 }}',
        '  return (\n    <Profiler id={isLatestAssistant ? "MessageBubble:latest" : "MessageBubble:historical"} onRender={(...a) => (window as unknown as { __ON_PROFILER__?: (...args: unknown[]) => void }).__ON_PROFILER__?.(...a)}>\n    <motion.div\n      initial={{ opacity: 0, y: 8 }}',
      );
      out = out.replace(
        '          onCancel={() => onCancel(message.id, confirmation.token)}\n        />\n      ))}\n    </motion.div>\n  );\n});',
        '          onCancel={() => onCancel(message.id, confirmation.token)}\n        />\n      ))}\n    </motion.div>\n    </Profiler>\n  );\n});',
      );

      return { code: out, map: null };
    },
  };
}

const server = await createServer({
  configFile: false,
  root: process.cwd(),
  base: "/",
  server: { host: "127.0.0.1", port, strictPort: true },
  plugins: [reactProfilerPlugin(), react()],
});

await server.listen();
console.log(`PROFILER_SERVER_READY http://127.0.0.1:${port}`);
