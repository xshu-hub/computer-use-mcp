using System;
using System.Diagnostics;
using System.IO;
using System.Threading;

public static class WindowsComputerUseOcr {
  static readonly int Pid = Process.GetCurrentProcess().Id;

  static WindowsComputerUseOcr() {
    AppDomain.CurrentDomain.ProcessExit += (sender, args) => {
      File.AppendAllText(Environment.GetEnvironmentVariable("WCU_OCR_CLEAN_EXIT"), Pid + "\n");
    };
  }

  public static string RecognizeBytes(byte[] png, string language, string query) {
    if (png.Length < 8 || png[0] != 137 || png[1] != 80) throw new ArgumentException("Unexpected synthetic PNG");
    if (language == "cancel") {
      using (var stop = EventWaitHandle.OpenExisting(Environment.GetEnvironmentVariable("WCU_CANCEL_EVENT"))) stop.Set();
      Thread.Sleep(TimeSpan.FromSeconds(30));
      throw new Exception("The cancelled fixture was not stopped");
    }
    if (language == "hang") {
      File.WriteAllText(Environment.GetEnvironmentVariable("WCU_OCR_HARD_READY"), Pid.ToString());
      Thread.Sleep(TimeSpan.FromSeconds(30));
      throw new Exception("The orphaned fixture was not stopped");
    }
    if (language == "exit") Environment.Exit(17);
    if (language == "error") throw new Exception("Synthetic OCR recognition failure");
    return "LANG\t" + language + "\nSCALE\t1.5\nLINE\t\u6587\u5b57\t\u6587\u5b57\u001e1,2,3,4\u001f\n";
  }
}
