import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Badge } from "@/components/ui/badge";
import { Skeleton } from "@/components/ui/skeleton";
import { Button } from "@/components/ui/button";
import { Users as UsersIcon, Search, ExternalLink, Copy, Check } from "lucide-react";
import { useToast } from "@/hooks/use-toast";
import type { TrackedUser } from "@shared/schema";

function formatDate(value: string | Date | null | undefined) {
  if (!value) return "—";
  const d = typeof value === "string" ? new Date(value) : value;
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString();
}

function fullName(u: TrackedUser) {
  return [u.firstName, u.lastName].filter(Boolean).join(" ").trim() || "—";
}

function CopyButton({ value }: { value: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <Button
      variant="ghost"
      size="icon"
      className="h-7 w-7"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(value);
          setCopied(true);
          setTimeout(() => setCopied(false), 1200);
        } catch {}
      }}
      data-testid={`button-copy-${value}`}
    >
      {copied ? <Check className="h-3.5 w-3.5 text-green-600" /> : <Copy className="h-3.5 w-3.5" />}
    </Button>
  );
}

export default function UsersPage() {
  const { toast } = useToast();
  const [search, setSearch] = useState("");

  const { data: users, isLoading, isError } = useQuery<TrackedUser[]>({
    queryKey: ["/api/users/all"],
    refetchInterval: 15000,
  });

  const filtered = useMemo(() => {
    if (!users) return [];
    const q = search.trim().toLowerCase();
    if (!q) return users;
    return users.filter((u) => {
      const hay = [
        u.username || "",
        u.firstName || "",
        u.lastName || "",
        u.chatId || "",
        u.botId || "",
      ]
        .join(" ")
        .toLowerCase();
      return hay.includes(q);
    });
  }, [users, search]);

  const totalByBot = useMemo(() => {
    const map = new Map<string, number>();
    (users || []).forEach((u) => map.set(u.botId, (map.get(u.botId) || 0) + 1));
    return Array.from(map.entries()).sort((a, b) => b[1] - a[1]);
  }, [users]);

  return (
    <div className="p-4 sm:p-6 max-w-7xl mx-auto">
      <div className="mb-6 flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-3">
          <div className="w-10 h-10 rounded-lg bg-telegram/10 flex items-center justify-center">
            <UsersIcon className="h-5 w-5 text-telegram" />
          </div>
          <div>
            <h1 className="text-2xl font-semibold text-gray-900" data-testid="text-page-title">Users</h1>
            <p className="text-sm text-gray-500">Everyone who has interacted with any bot</p>
          </div>
        </div>
        <div className="flex items-center gap-2">
          <Badge variant="secondary" data-testid="badge-total-users">
            {users ? `${users.length} total` : "…"}
          </Badge>
          {totalByBot.map(([botId, count]) => (
            <Badge key={botId} variant="outline" data-testid={`badge-bot-${botId}`}>
              Bot {botId}: {count}
            </Badge>
          ))}
        </div>
      </div>

      <Card>
        <CardHeader className="pb-3">
          <div className="flex items-center justify-between gap-3 flex-wrap">
            <CardTitle className="text-lg">Tracked users</CardTitle>
            <div className="relative w-full sm:w-72">
              <Search className="absolute left-2.5 top-2.5 h-4 w-4 text-gray-400" />
              <Input
                placeholder="Search by @username, name, or ID…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                className="pl-8"
                data-testid="input-search-users"
              />
            </div>
          </div>
        </CardHeader>
        <CardContent>
          {isLoading ? (
            <div className="space-y-2">
              {Array.from({ length: 6 }).map((_, i) => (
                <Skeleton key={i} className="h-12 w-full" />
              ))}
            </div>
          ) : isError ? (
            <div className="text-center text-sm text-red-600 py-10">
              Could not load users. Try refreshing the page.
            </div>
          ) : filtered.length === 0 ? (
            <div className="text-center text-sm text-gray-500 py-10" data-testid="text-empty-state">
              {users && users.length > 0 ? "No users match your search." : "No tracked users yet."}
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-sm">
                <thead>
                  <tr className="text-left text-xs uppercase text-gray-500 border-b">
                    <th className="py-2 pr-3 font-medium">Username</th>
                    <th className="py-2 pr-3 font-medium">Name</th>
                    <th className="py-2 pr-3 font-medium">Telegram ID</th>
                    <th className="py-2 pr-3 font-medium">Bot</th>
                    <th className="py-2 pr-3 font-medium">Last seen</th>
                    <th className="py-2 pr-3 font-medium">First seen</th>
                  </tr>
                </thead>
                <tbody>
                  {filtered.map((u) => (
                    <tr
                      key={u.id}
                      className="border-b last:border-b-0 hover-elevate"
                      data-testid={`row-user-${u.chatId}`}
                    >
                      <td className="py-2 pr-3">
                        {u.username ? (
                          <a
                            href={`https://t.me/${u.username}`}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="text-telegram inline-flex items-center gap-1 hover:underline"
                            data-testid={`link-username-${u.chatId}`}
                          >
                            @{u.username}
                            <ExternalLink className="h-3 w-3" />
                          </a>
                        ) : (
                          <span className="text-gray-400">—</span>
                        )}
                      </td>
                      <td className="py-2 pr-3">{fullName(u)}</td>
                      <td className="py-2 pr-3">
                        <div className="flex items-center gap-1">
                          <span className="font-mono text-xs">{u.chatId}</span>
                          <CopyButton value={u.chatId} />
                        </div>
                      </td>
                      <td className="py-2 pr-3">
                        <Badge variant="outline" className="font-mono text-xs">
                          {u.botId}
                        </Badge>
                      </td>
                      <td className="py-2 pr-3 text-gray-600">{formatDate(u.lastSeen)}</td>
                      <td className="py-2 pr-3 text-gray-600">{formatDate(u.createdAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </CardContent>
      </Card>
    </div>
  );
}
