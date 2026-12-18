# Local data · 隐私

FileFilter reads filenames and, when content matching is enabled, may extract local text. Configuration, indexes, cached analysis, receipts and logs can identify files. Keep them outside Git.

The Studio support folder is `~/Library/Application Support/FileFilter Studio Public`. Development uses `~/Library/Application Support/filefilter Public`. Check configured receipt paths separately. Public defaults use `~/Documents/FileFilter` for destinations and start with empty mappings. Choose folders deliberately. A cloud-synced destination can propagate a move to other devices.

Use generated examples for bug reports. Do not attach real settings, content indexes, receipts, credentials or screenshots of private folders. Review every staged file and its history before publishing.

内容识别可能读取文件正文。配置、缓存、日志和归档记录都可能包含路径。提交问题时请用虚构样本复现。云端目录中的移动可能同步到其他设备，先用临时目录测试。
