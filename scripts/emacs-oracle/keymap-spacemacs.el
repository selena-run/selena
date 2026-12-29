;;; keymap-spacemacs.el --- 静态读 Spacemacs 自带层里的键位 -*- lexical-binding: t; -*-
;;
;; emacs -Q --batch -l keymap-spacemacs.el 层目录 输出文件 层…     由 keys.sh --dump 调用。
;;
;; 只用 reader 把源码读成表,再认几个绑键的宏,**一行都不执行**:不装包、不碰谁的配置。
;; 代价:哪一层最后赢、条件成不成立都不知道,同一个键几层都绑了就全列出来;键是运行时拼出来
;; 的读不到,只数个数。
;; 只管照实倒出来;去掉用不上的图、写成仓库里那份在 keys-dump.mjs。

(require 'json)
(require 'cl-lib)

(defvar ks-rows nil)
(defvar ks-layer nil "正在读的那一层的名字。")
(defvar ks-unread nil "键不是字面量的那些,记下是哪一层。")

(defun ks-key (x)
  "把写在源码里的键 X 变成 key-description 那种写法;不是字面量给 nil。"
  (ignore-errors
    (cond ((stringp x) (key-description (if (string-match-p "[[:cntrl:]]" x) x (kbd x))))
          ((and (memq (car-safe x) '(kbd key-parse)) (stringp (cadr x))) (key-description (kbd (cadr x))))
          ;; osx 层自己的写法:⌘ 加这个键。⌘ 在 Emacs 里算哪个修饰键各人设的不同,这里一律写成 s-。
          ((and (eq (car-safe x) 'kbd-mac-command) (stringp (cadr x))) (key-description (kbd (concat "s-" (cadr x)))))
          ((vectorp x) (key-description x)))))

(defun ks-cmd (x)
  "命令的名字。写成函数体的一律叫 lambda,不把代码带出来。"
  (cond ((and (memq (car-safe x) '(quote function)) (symbolp (cadr x)) (cadr x)) (symbol-name (cadr x)))
        ;; '("which-key 里的说明" . 命令)
        ((and (eq (car-safe x) 'quote) (stringp (car-safe (cadr x))) (symbolp (cdr (cadr x))) (cdr (cadr x))) (symbol-name (cdr (cadr x))))
        ((null x) nil)
        ((symbolp x) (symbol-name x))
        (t "lambda")))

(defun ks-name (x)
  "键位图 / 模式的名字。"
  (cond ((and (memq (car-safe x) '(quote function)) (symbolp (cadr x))) (symbol-name (cadr x)))
        ((and x (symbolp x)) (symbol-name x))
        (t "?")))

(defun ks-add (kind map key cmd)
  (cond ((null key) (push ks-layer ks-unread))
        (cmd (push `((kind . ,kind) (map . ,map) (key . ,key) (cmd . ,cmd) (layer . ,ks-layer)) ks-rows))))

(defun ks-pairs (kind map plist)
  (cl-loop for (k c) on plist by #'cddr do (ks-add kind map (ks-key k) (ks-cmd c))))

(defun ks-bind-tree (n pre kind map)
  "spacebind 的一个节点 N。上面几级的键是 PRE。"
  (when (stringp (car-safe n))
    (let* ((k (ks-key (car n))) (key (and k (concat pre (if (string= pre "") "" " ") k))))
      (if (stringp (cadr n))
          (progn (ks-add "prefix" map key (cadr n))
                 (when key (dolist (c (cddr n)) (ks-bind-tree c key kind map))))
        (ks-add kind map key (ks-cmd (cadr n)))))))

(defun ks-section (args want)
  "ARGS 里关键字 WANT 后面、下一个关键字前面的那几项。"
  (cl-loop for x in (cdr (memq want args)) until (keywordp x) collect x))

(defun ks-visit (f)
  (when (consp f)
    (pcase (car f)
      ((or 'spacemacs/set-leader-keys 'evil-leader/set-key) (ks-pairs "leader" "M-m" (cdr f)))
      ((or 'spacemacs/set-leader-keys-for-major-mode 'spacemacs/set-leader-keys-for-minor-mode)
       (ks-pairs "major" (ks-name (cadr f)) (cddr f)))
      ('spacemacs/declare-prefix (ks-add "prefix" "M-m" (ks-key (nth 1 f)) (and (stringp (nth 2 f)) (nth 2 f))))
      ((or 'global-set-key 'keymap-global-set) (ks-add "map" "global-map" (ks-key (nth 1 f)) (ks-cmd (nth 2 f))))
      ((or 'define-key 'keymap-set) (ks-add "map" (ks-name (nth 1 f)) (ks-key (nth 2 f)) (ks-cmd (nth 3 f))))
      ((or 'bind-key 'bind-key*)
       (ks-add "map" (if (nth 3 f) (ks-name (nth 3 f)) "global-map") (ks-key (nth 1 f)) (ks-cmd (nth 2 f))))
      ('spacemacs|spacebind
       (dolist (n (apply #'append (ks-section (cdr f) :global))) (ks-bind-tree n "" "leader" "M-m"))
       (dolist (sec '(:major :minor))
         (dolist (g (ks-section (cdr f) sec))
           (dolist (m (if (consp (car-safe g)) g (list g)))
             (dolist (n (cdr m)) (ks-bind-tree n "" "major" (ks-name (car m))))))))
      ('spacemacs|add-toggle
       (when-let* ((k (plist-get (cddr f) :evil-leader)))
         (ks-add "leader" "M-m" (ks-key k) (format "spacemacs/toggle-%s" (nth 1 f)))))
      ('spacemacs|define-transient-state
       (let ((name (symbol-name (nth 1 f))))
         (when-let* ((k (car (ks-section (cddr f) :evil-leader))))
           (ks-add "leader" "M-m" (ks-key k) (format "spacemacs/%s-transient-state/body" name)))
         (dolist (b (ks-section (cddr f) :bindings))
           ;; 没写命令的那几个(多半是 q)按下去就是退出。
           (ks-add "transient" name (ks-key (car-safe b)) (or (ks-cmd (nth 1 b)) "exit"))))))
    (let ((x f))
      (while (consp x)
        (ks-visit (car x))
        (setq x (cdr x))))))

(let* ((root (file-name-as-directory (expand-file-name (pop command-line-args-left))))
       (out (pop command-line-args-left))
       (dirs command-line-args-left))
  (setq command-line-args-left nil)
  (dolist (dir dirs)
    (let ((full (concat root dir)))
      (unless (file-directory-p full) (error "Spacemacs 里没有这一层:%s" dir))
      (dolist (file (directory-files-recursively full "\\.el\\'"))
        (let ((parts (split-string (substring file (length root)) "/")))
          ;; 路径是 +分类/层/….el。
          (unless (or (member "test" parts) (member "tests" parts))
            (setq ks-layer (nth 1 parts))
            (with-temp-buffer
              (insert-file-contents file)
              (goto-char (point-min))
              (condition-case err
                  (while t (ks-visit (read (current-buffer))))
                (end-of-file nil)
                (error (error "%s 读到一半读不下去:%S" file err)))))))))
  (let ((coding-system-for-write 'utf-8))
    (write-region (json-encode `((rows . ,(vconcat (nreverse ks-rows))) (unread . ,(vconcat ks-unread)))) nil out nil 'quiet)))

;;; keymap-spacemacs.el ends here
