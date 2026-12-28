import { contextBridge, ipcRenderer, webUtils } from "electron";

interface SaveFileDialogOptions {
  title: string;
  defaultPath: string;
  filters: { name: string; extensions: string[] }[];
}

interface ExportScorePdfOptions {
  filePath: string;
  title: string;
  subtitle: string;
  svgPages: string[];
}

contextBridge.exposeInMainWorld("noteforge", {
  getBackendUrl: (): Promise<string> => ipcRenderer.invoke("noteforge:getBackendUrl"),

  getDroppedFilePath: (file: File): string => {
    try {
      return webUtils.getPathForFile(file);
    } catch {
      return "";
    }
  },

  openAudioFileDialog: (): Promise<{ filePath: string; name: string } | null> =>
    ipcRenderer.invoke("noteforge:openAudioFileDialog"),

  openProjectDialog: (): Promise<{ filePath: string; content: string } | null> =>
    ipcRenderer.invoke("noteforge:openProjectDialog"),

  saveFileDialog: (opts: SaveFileDialogOptions): Promise<string | null> =>
    ipcRenderer.invoke("noteforge:saveFileDialog", opts),

  writeBinaryFile: (filePath: string, base64Data: string): Promise<void> =>
    ipcRenderer.invoke("noteforge:writeBinaryFile", filePath, base64Data),

  writeTextFile: (filePath: string, textData: string): Promise<void> =>
    ipcRenderer.invoke("noteforge:writeTextFile", filePath, textData),

  exportScorePdf: (opts: ExportScorePdfOptions): Promise<void> =>
    ipcRenderer.invoke("noteforge:exportScorePdf", opts),
});
