import { fmtTime } from "../api";
import { api } from "../api";
import { Card, usePoll } from "../ui";

interface Poll {
  id: string;
  chat: { name: string };
  question: string;
  multiple: boolean;
  createdAt: number;
  voters: number;
  options: { text: string; votes: number; voters?: string[] }[];
}

export function Polls() {
  const list = usePoll(() => api.get<{ polls: Poll[] }>("/api/polls"), 10000);
  if (!list.data) return <p className="mut">Loading...</p>;
  if (list.data.polls.length === 0) return <Card><p className="mut">No polls yet. Ask your assistant, for example: "ask the choir group which service time works, 8am or 10am".</p></Card>;

  return (
    <div className="grid gap-4">
      {list.data.polls.map((p) => {
        const top = Math.max(1, ...p.options.map((o) => o.votes));
        return (
          <Card key={p.id}>
            <h2 className="font-bold">{p.question}</h2>
            <p className="mut">{p.chat.name} - {fmtTime(p.createdAt)} - {p.voters} {p.voters === 1 ? "person" : "people"} voted{p.multiple ? ", several choices allowed" : ""}</p>
            <ul className="mt-3 grid gap-3">
              {p.options.map((o) => (
                <li key={o.text}>
                  <div className="flex justify-between gap-2 text-sm"><span className="min-w-0 break-words">{o.text}</span><b>{o.votes}</b></div>
                  <div className="mt-1 h-2 rounded-full bg-(--soft)"><div className="h-2 rounded-full bg-(--ac)" style={{ width: `${(o.votes / top) * 100}%` }} /></div>
                  {o.voters && o.voters.length > 0 && <p className="mut mt-1 text-xs">{o.voters.join(", ")}</p>}
                </li>
              ))}
            </ul>
          </Card>
        );
      })}
    </div>
  );
}
