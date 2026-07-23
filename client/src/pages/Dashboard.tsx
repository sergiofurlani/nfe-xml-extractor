import { useState, useCallback } from "react";
import { trpc } from "@/lib/trpc";

const BRAZIL_UFS = [
  "AC","AL","AM","AP","BA","CE","DF","ES","GO","MA",
  "MG","MS","MT","PA","PB","PE","PI","PR","RJ","RN",
  "RO","RR","RS","SC","SE","SP","TO",
];

function todayStr(): string {
  return new Date().toISOString().slice(0, 10);
}

interface DashboardProps {
  username: string;
  onLogout: () => void;
}

interface DownloadState {
  [uf: string]: "idle" | "loading" | "done" | "error";
}

interface CountResult {
  destUf: string;
  count: number;
}

export default function Dashboard({ username, onLogout }: DashboardProps) {
  const [dataInicio, setDataInicio] = useState(todayStr());
  const [dataFim, setDataFim] = useState(todayStr());
  const [selectedUfs, setSelectedUfs] = useState<string[]>([]);
  const [downloadState, setDownloadState] = useState<DownloadState>({});
  const [downloadErrors, setDownloadErrors] = useState<Record<string, string>>({});
  const [counts, setCounts] = useState<CountResult[] | null>(null);
  const [countError, setCountError] = useState("");

  const logoutMutation = trpc.nfe.logoutApp.useMutation({
    onSuccess: () => {
      localStorage.removeItem("nfe_token");
      localStorage.removeItem("nfe_username");
      onLogout();
    },
  });

  const countQuery = trpc.nfe.countByUf.useQuery(
    { dataInicio, dataFim, ufs: selectedUfs },
    {
      enabled: false,
    }
  );

  const downloadMutation = trpc.nfe.downloadZip.useMutation();

  const toggleUf = (uf: string) => {
    setSelectedUfs(prev =>
      prev.includes(uf) ? prev.filter(u => u !== uf) : [...prev, uf]
    );
    setCounts(null);
  };

  const toggleAll = () => {
    if (selectedUfs.length === BRAZIL_UFS.length) {
      setSelectedUfs([]);
    } else {
      setSelectedUfs([...BRAZIL_UFS]);
    }
    setCounts(null);
  };

  const handlePreview = async () => {
    if (selectedUfs.length === 0) {
      setCountError("Selecione ao menos um estado.");
      return;
    }
    setCountError("");
    setCounts(null);
    try {
      const result = await countQuery.refetch();
      if (result.data) setCounts(result.data.counts);
    } catch (err: unknown) {
      setCountError(err instanceof Error ? err.message : "Erro ao consultar.");
    }
  };

  const downloadZip = useCallback(async (uf: string) => {
    setDownloadState(prev => ({ ...prev, [uf]: "loading" }));
    setDownloadErrors(prev => { const n = { ...prev }; delete n[uf]; return n; });

    try {
      const result = await downloadMutation.mutateAsync({ dataInicio, dataFim, uf });

      // Decode base64 and trigger browser download
      const byteChars = atob(result.base64);
      const byteNums = new Array(byteChars.length);
      for (let i = 0; i < byteChars.length; i++) byteNums[i] = byteChars.charCodeAt(i);
      const byteArray = new Uint8Array(byteNums);
      const blob = new Blob([byteArray], { type: "application/zip" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = result.filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);

      setDownloadState(prev => ({ ...prev, [uf]: "done" }));
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : "Erro ao gerar ZIP.";
      setDownloadErrors(prev => ({ ...prev, [uf]: msg }));
      setDownloadState(prev => ({ ...prev, [uf]: "error" }));
    }
  }, [dataInicio, dataFim, downloadMutation]);

  const downloadAll = async () => {
    for (const uf of selectedUfs) {
      await downloadZip(uf);
    }
  };

  const countMap = Object.fromEntries((counts ?? []).map(c => [c.destUf, c.count]));
  const totalNfes = (counts ?? []).reduce((s, c) => s + c.count, 0);

  return (
    <div className="min-h-screen bg-gray-50">
      {/* Header */}
      <header className="bg-white border-b border-gray-200 px-6 py-4">
        <div className="max-w-5xl mx-auto flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 bg-gray-900 rounded-xl flex items-center justify-center">
              <svg className="w-5 h-5 text-white" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={1.8}>
                <path strokeLinecap="round" strokeLinejoin="round" d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
              </svg>
            </div>
            <div>
              <h1 className="text-sm font-semibold text-gray-900">Extrator de NF-e XML</h1>
              <p className="text-xs text-gray-500">{username}</p>
            </div>
          </div>
          <button
            onClick={() => logoutMutation.mutate()}
            className="text-xs text-gray-500 hover:text-gray-900 transition flex items-center gap-1.5"
          >
            <svg className="w-4 h-4" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
              <path strokeLinecap="round" strokeLinejoin="round" d="M17 16l4-4m0 0l-4-4m4 4H7m6 4v1a3 3 0 01-3 3H6a3 3 0 01-3-3V7a3 3 0 013-3h4a3 3 0 013 3v1" />
            </svg>
            Sair
          </button>
        </div>
      </header>

      <main className="max-w-5xl mx-auto px-6 py-8 space-y-6">
        {/* Filters card */}
        <div className="bg-white border border-gray-200 rounded-2xl p-6">
          <h2 className="text-sm font-semibold text-gray-900 mb-4">Filtros de extração</h2>

          {/* Date range */}
          <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 mb-6">
            <div>
              <label className="block text-xs font-medium text-gray-600 uppercase tracking-wide mb-1.5">
                Data início
              </label>
              <input
                type="date"
                value={dataInicio}
                onChange={e => { setDataInicio(e.target.value); setCounts(null); }}
                className="w-full px-3 py-2.5 border border-gray-200 rounded-lg text-sm text-gray-900 focus:outline-none focus:ring-2 focus:ring-gray-900 focus:border-transparent transition"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-gray-600 uppercase tracking-wide mb-1.5">
                Data fim
              </label>
              <input
                type="date"
                value={dataFim}
                onChange={e => { setDataFim(e.target.value); setCounts(null); }}
                className="w-full px-3 py-2.5 border border-gray-200 rounded-lg text-sm text-gray-900 focus:outline-none focus:ring-2 focus:ring-gray-900 focus:border-transparent transition"
              />
            </div>
          </div>

          {/* UF selection */}
          <div className="mb-4">
            <div className="flex items-center justify-between mb-2">
              <label className="text-xs font-medium text-gray-600 uppercase tracking-wide">
                Estados de destino
              </label>
              <button
                onClick={toggleAll}
                className="text-xs text-gray-500 hover:text-gray-900 underline underline-offset-2 transition"
              >
                {selectedUfs.length === BRAZIL_UFS.length ? "Desmarcar todos" : "Selecionar todos"}
              </button>
            </div>
            <div className="grid grid-cols-5 sm:grid-cols-9 gap-1.5">
              {BRAZIL_UFS.map(uf => {
                const selected = selectedUfs.includes(uf);
                const cnt = countMap[uf];
                return (
                  <button
                    key={uf}
                    onClick={() => toggleUf(uf)}
                    className={`relative px-2 py-2 rounded-lg text-xs font-medium transition active:scale-95 ${
                      selected
                        ? "bg-gray-900 text-white"
                        : "bg-gray-100 text-gray-600 hover:bg-gray-200"
                    }`}
                  >
                    {uf}
                    {cnt !== undefined && (
                      <span className={`block text-[10px] font-normal mt-0.5 ${selected ? "text-gray-300" : "text-gray-400"}`}>
                        {cnt}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>

          {/* Selected summary */}
          {selectedUfs.length > 0 && (
            <p className="text-xs text-gray-500 mb-4">
              {selectedUfs.length} estado(s) selecionado(s): {selectedUfs.sort().join(", ")}
            </p>
          )}

          {/* Preview button */}
          <button
            onClick={handlePreview}
            disabled={countQuery.isFetching || selectedUfs.length === 0}
            className="px-4 py-2 border border-gray-300 rounded-lg text-sm text-gray-700 hover:bg-gray-50 active:scale-[0.98] transition disabled:opacity-50 disabled:cursor-not-allowed"
          >
            {countQuery.isFetching ? "Consultando..." : "Consultar quantidade"}
          </button>

          {countError && (
            <p className="mt-3 text-sm text-red-600">{countError}</p>
          )}

          {/* Count results */}
          {counts !== null && (
            <div className="mt-4 p-4 bg-gray-50 rounded-xl border border-gray-100">
              {counts.length === 0 ? (
                <p className="text-sm text-gray-500">Nenhuma NF-e encontrada para os filtros selecionados.</p>
              ) : (
                <>
                  <p className="text-sm font-medium text-gray-900 mb-2">
                    {totalNfes.toLocaleString("pt-BR")} NF-e(s) encontrada(s) — {counts.length} estado(s)
                  </p>
                  <div className="flex flex-wrap gap-2">
                    {counts.map(c => (
                      <span key={c.destUf} className="inline-flex items-center gap-1 px-2.5 py-1 bg-white border border-gray-200 rounded-lg text-xs text-gray-700">
                        <span className="font-medium">{c.destUf}</span>
                        <span className="text-gray-400">{c.count.toLocaleString("pt-BR")}</span>
                      </span>
                    ))}
                  </div>
                </>
              )}
            </div>
          )}
        </div>

        {/* Download card */}
        {selectedUfs.length > 0 && (
          <div className="bg-white border border-gray-200 rounded-2xl p-6">
            <div className="flex items-center justify-between mb-4">
              <h2 className="text-sm font-semibold text-gray-900">Download por estado</h2>
              <button
                onClick={downloadAll}
                disabled={Object.values(downloadState).some(s => s === "loading")}
                className="px-4 py-2 bg-gray-900 text-white rounded-lg text-xs font-medium hover:bg-gray-800 active:scale-[0.98] transition disabled:opacity-50 disabled:cursor-not-allowed"
              >
                Baixar todos ({selectedUfs.length})
              </button>
            </div>

            <div className="space-y-2">
              {selectedUfs.sort().map(uf => {
                const state = downloadState[uf] ?? "idle";
                const errMsg = downloadErrors[uf];
                const cnt = countMap[uf];
                return (
                  <div key={uf} className="flex items-center justify-between py-2.5 px-4 bg-gray-50 rounded-xl border border-gray-100">
                    <div className="flex items-center gap-3">
                      <span className="text-sm font-medium text-gray-900 w-8">{uf}</span>
                      {cnt !== undefined && (
                        <span className="text-xs text-gray-400">{cnt.toLocaleString("pt-BR")} NF-e(s)</span>
                      )}
                      {errMsg && (
                        <span className="text-xs text-red-600">{errMsg}</span>
                      )}
                    </div>
                    <button
                      onClick={() => downloadZip(uf)}
                      disabled={state === "loading"}
                      className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-medium transition active:scale-95 ${
                        state === "done"
                          ? "bg-green-50 text-green-700 border border-green-200"
                          : state === "error"
                          ? "bg-red-50 text-red-700 border border-red-200 hover:bg-red-100"
                          : state === "loading"
                          ? "bg-gray-100 text-gray-400 cursor-not-allowed"
                          : "bg-white border border-gray-200 text-gray-700 hover:bg-gray-50"
                      }`}
                    >
                      {state === "loading" && (
                        <svg className="w-3.5 h-3.5 animate-spin" fill="none" viewBox="0 0 24 24">
                          <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4" />
                          <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z" />
                        </svg>
                      )}
                      {state === "done" && (
                        <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2.5}>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M5 13l4 4L19 7" />
                        </svg>
                      )}
                      {state === "error" && (
                        <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M4 4l16 16M4 20L20 4" />
                        </svg>
                      )}
                      {state === "idle" && (
                        <svg className="w-3.5 h-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}>
                          <path strokeLinecap="round" strokeLinejoin="round" d="M4 16v1a3 3 0 003 3h10a3 3 0 003-3v-1m-4-4l-4 4m0 0l-4-4m4 4V4" />
                        </svg>
                      )}
                      {state === "loading" ? "Gerando..." : state === "done" ? "Baixado" : state === "error" ? "Tentar novamente" : "Baixar ZIP"}
                    </button>
                  </div>
                );
              })}
            </div>

            <p className="text-xs text-gray-400 mt-4">
              Cada arquivo ZIP contém os XMLs nomeados pela chave de acesso (44 dígitos) no padrão SEFAZ.
            </p>
          </div>
        )}
      </main>
    </div>
  );
}
